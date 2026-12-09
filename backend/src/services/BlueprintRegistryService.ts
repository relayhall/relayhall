import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { authorizationRepository } from './AuthorizationRepository';
import { authorizationService, type AuthorizationActor, type AuthorizationAction } from './AuthorizationService';
import { auditService, type AuditActor } from './AuditService';
import { executionDriftService, type BlueprintDraftNeedsAdjustment } from './ExecutionDriftService';
import { BlueprintError, blueprintDigests, validateBlueprintDocument, stableBlueprintJson,
  type BlueprintBodyConfiguration, type BlueprintDocument } from '../utils/blueprintDocument';
import { scopesNamedByDenial, type RequiredScope } from '../utils/scopeMap';
import { groupOwnershipStandingTest, groupTransferAuditFields, type GroupTransferStanding } from './GroupOwnershipTransfer';
import { ownerKindOf, type OwnerKind } from '../utils/ownerFacts';

export interface BlueprintReader {
  actor: AuthorizationActor;
  audit: AuditActor;
  rootSession: boolean;
}
type Queryable = Pick<PoolClient, 'query'>;
/** One Blueprint draft or review version with role entries that need adjustment (card e8abb985 OL-3). */
export interface BlueprintDriftHolder {
  blueprintId: string;
  key: string;
  versionId: string;
  version: number;
  status: 'draft' | 'review';
  name: string;
  marks: BlueprintDraftNeedsAdjustment[];
}
async function draftDriftFields(
  q: Queryable,
  document: BlueprintDocument,
  actor: AuthorizationActor,
): Promise<{
  needsAdjustment: BlueprintDraftNeedsAdjustment[];
  needsAdjustmentTruncated?: true;
  needsAdjustmentRefCap?: number;
  needsAdjustmentWarning?: string;
}> {
  const judgment = await executionDriftService.judgeBlueprintDocumentWithMeta(q, document, actor);
  return {
    needsAdjustment: judgment.marks,
    ...(judgment.truncated ? {
      needsAdjustmentTruncated: true as const,
      needsAdjustmentRefCap: judgment.cap,
      needsAdjustmentWarning: `Blueprint connector drift check evaluated the first ${judgment.cap} of ${judgment.totalRefCount} distinct connector references; remaining references were not checked.`,
    } : {}),
  };
}

export function blueprintScope(caller: BlueprintReader, scope: RequiredScope): boolean {
  return authorizationService.authorizeRoute(caller.actor, scope).allowed;
}
export function requireBlueprintScope(caller: BlueprintReader, scope: RequiredScope): void {
  const decision = authorizationService.authorizeRoute(caller.actor, scope);
  if (decision.allowed) return;
  // The prose is unchanged. The scope also rides as data (details.requiredScopes)
  // only when its absence is the whole reason: a role ceiling or an
  // unauthenticated caller names nothing (scopesNamedByDenial).
  throw new BlueprintError(403, 'SCOPE_REQUIRED', `Required scope: ${scope}`, undefined,
    scopesNamedByDenial(scope, decision.denial));
}
export function blueprintNotFound(): never { throw new BlueprintError(404, 'BLUEPRINT_NOT_FOUND', 'Blueprint not found'); }
const BLUEPRINT_OWNER_SELECT = `bp_owner.kind AS owner_kind, COALESCE(NULLIF(BTRIM(bp_owner_group.name), ''), NULLIF(BTRIM(bp_owner.display_name), ''), bp_owner.handle) AS owner_display_name`;
const BLUEPRINT_OWNER_JOIN = `LEFT JOIN principals bp_owner ON bp_owner.id = b.owner_principal_id LEFT JOIN groups bp_owner_group ON bp_owner_group.id = bp_owner.id AND bp_owner.kind = 'group'`;

function resolveBlueprintOwnerFields(
  ownerPrincipalId: string | null,
  row: { owner_kind?: unknown; owner_display_name?: unknown } | undefined,
): { ownerKind: OwnerKind | null; ownerDisplayName: string | null } {
  if (!ownerPrincipalId) return { ownerKind: null, ownerDisplayName: null };
  const rawName = typeof row?.owner_display_name === 'string' ? row.owner_display_name.trim() : '';
  return {
    ownerKind: ownerKindOf(row?.owner_kind),
    ownerDisplayName: rawName || null,
  };
}
async function lineageAccount(principalId: string, queryable: Queryable = pool): Promise<string> {
  const found = await queryable.query(
    `WITH RECURSIVE up AS (
      SELECT id, parent_principal_id, 0 AS depth FROM principals WHERE id = $1
      UNION ALL
      SELECT p.id, p.parent_principal_id, up.depth + 1 FROM principals p JOIN up ON p.id = up.parent_principal_id
      WHERE up.depth < 16
    )
    SELECT id FROM up WHERE parent_principal_id IS NULL ORDER BY depth DESC LIMIT 1`,
    [principalId],
  );
  return found.rows[0]?.id ? String(found.rows[0].id) : principalId;
}
async function resolveBlueprintProvenance(
  caller: BlueprintReader,
  queryable: Queryable,
  importedSnapshot: boolean,
): Promise<'imported' | 'human-authored' | 'agent-drafted'> {
  if (importedSnapshot) return 'imported';
  if (caller.actor.role === 'agent' || (caller.actor.delegation?.links?.length ?? 0) > 1 || caller.actor.delegation?.links[0]?.parentPrincipalId) {
    return 'agent-drafted';
  }
  const row = (await queryable.query(
    'SELECT kind, parent_principal_id, legacy_identity FROM principals WHERE id = $1',
    [caller.actor.principalId],
  )).rows[0];
  if (row && row.kind === 'human' && row.parent_principal_id === null && !row.legacy_identity) {
    return 'human-authored';
  }
  return 'agent-drafted';
}
export class BlueprintRegistryService {
  constructor(readonly bodyConfiguration: BlueprintBodyConfiguration) {}

  /** The narrowing is part of this query, including key lookups. No candidate
   * document is read before its caller-specific predicate has admitted it. */
  async resolve(identifier: string, caller: BlueprintReader, action: AuthorizationAction,
    queryable: Queryable = pool, lock = false): Promise<any> {
    const scope = authorizationRepository.listScope(caller.actor, 'blueprint', action);
    const condition = scope.render(2);
    const found = await queryable.query(`SELECT b.* FROM ${scope.from}
      WHERE (b.id::text = $1 OR b.key = $1) AND ${condition.sql} ORDER BY b.id LIMIT 2${lock ? ' FOR UPDATE OF b' : ''}`,
    [identifier, ...condition.params]);
    if (found.rows.length !== 1) return blueprintNotFound();
    return found.rows[0];
  }
  private isAgentCaller(caller: BlueprintReader): boolean {
    return caller.actor.role === 'agent' || caller.actor.delegation?.links[0]?.kind === 'agent';
  }
  private isAccountOwnerWithWrite(ownerPrincipalId: string | null, caller: BlueprintReader): boolean {
    return !this.isAgentCaller(caller)
      && !caller.actor.delegation?.links?.[0]?.parentPrincipalId
      && caller.actor.principalId !== null
      && ownerPrincipalId !== null
      && ownerPrincipalId === caller.actor.principalId
      && blueprintScope(caller, 'blueprints:write');
  }
  private async hasDeleteStanding(
    blueprintId: string,
    ownerPrincipalId: string | null,
    caller: BlueprintReader,
    queryable: Queryable = pool,
    adminIds?: Set<string>,
  ): Promise<boolean> {
    if (this.isAgentCaller(caller)) return false;
    if (this.isAccountOwnerWithWrite(ownerPrincipalId, caller)) return true;
    if (!blueprintScope(caller, 'blueprints:admin')) return false;
    if (adminIds) return adminIds.has(blueprintId);
    return (await authorizationRepository.authorizedIds(caller.actor, 'blueprint', [blueprintId], 'admin', queryable)).has(blueprintId);
  }
  /**
   * Card 1528ae7b: for a READ, an instantiation counts only when its root
   * Project is one THIS caller may read - the shared Project read predicate
   * (`listScope`, the one GET /projects narrows by), behind the projects:read
   * ceiling every Project read rides. An instantiation in a Project the
   * caller cannot read is ABSENT from `instantiationCount`, `canDelete`,
   * `deleteBlockedReason` and the `delete` action. The predicate is on
   * `bi.root_project_id`; its placeholders start at `paramOffset`.
   *
   * The delete itself (`delete` below) still counts EVERY instantiation and
   * refuses with BLUEPRINT_HAS_INSTANTIATIONS, whose message neither names
   * nor counts them, so a hidden instantiation still blocks the delete.
   */
  private instantiationVisibility(caller: BlueprintReader, paramOffset: number): { sql: string; params: unknown[] } {
    if (!blueprintScope(caller, 'projects:read')) return { sql: 'FALSE', params: [] };
    const scope = authorizationRepository.listScope(caller.actor, 'project', 'read');
    const condition = scope.render(paramOffset);
    return { sql: `bi.root_project_id IN (SELECT ${scope.id} FROM ${scope.from} WHERE ${condition.sql})`, params: condition.params };
  }
  private async deleteState(
    blueprintId: string,
    publishedVersionId: string | null,
    queryable: Queryable = pool,
    /** Given for a read: count only instantiations this caller may see. Omitted for the delete act. */
    viewer?: BlueprintReader,
  ): Promise<{ instantiationCount: number; hasPublishedVersion: boolean }> {
    const visibility = viewer ? this.instantiationVisibility(viewer, 2) : null;
    const [instRes, pubRes] = await Promise.all([
      queryable.query(
        `SELECT COUNT(*)::int AS count FROM blueprint_instantiations bi
          WHERE bi.blueprint_id = $1${visibility ? ` AND ${visibility.sql}` : ''}`,
        [blueprintId, ...(visibility?.params ?? [])]),
      publishedVersionId !== null
        ? Promise.resolve({ rows: [{ has_published: true }] })
        : queryable.query("SELECT EXISTS (SELECT 1 FROM blueprint_versions WHERE blueprint_id = $1 AND status = 'published') AS has_published", [blueprintId]),
    ]);
    return {
      instantiationCount: Number(instRes.rows[0]?.count ?? 0),
      hasPublishedVersion: Boolean(pubRes.rows[0]?.has_published),
    };
  }
  async availableActions(
    parentId: string,
    version: any,
    caller: BlueprintReader,
    precomputed?: { canDelete?: boolean },
  ): Promise<string[]> {
    const actions: string[] = [];
    const can = async (scope: RequiredScope, action: AuthorizationAction) => blueprintScope(caller, scope)
      && (await authorizationRepository.authorizedIds(caller.actor, 'blueprint', [parentId], action)).has(parentId);
    if (version.status === 'published' && await can('blueprints:use','use')) actions.push('instantiate');
    if (await can('blueprints:write','write')) {
      actions.push('new-version');
      if (version.status === 'draft') actions.push('edit','submit');
      if (version.status === 'review' && version.author_principal_id === caller.actor.principalId) actions.push('withdraw');
    }
    const agent = this.isAgentCaller(caller);
    if (!agent && await can('blueprints:admin','admin')) {
      if (version.status === 'review') {
        actions.push('reject');
        const [authorRoot, callerRoot] = caller.actor.principalId && version.author_principal_id
          ? await Promise.all([lineageAccount(version.author_principal_id), lineageAccount(caller.actor.principalId)])
          : [version.author_principal_id, caller.actor.principalId];
        if (authorRoot !== callerRoot) actions.push('publish');
      }
      if (version.status === 'published') actions.push('retire');
    }
    if (precomputed?.canDelete !== undefined) {
      if (precomputed.canDelete) actions.push('delete');
    } else if (version.status !== 'published') {
      const parentRow = (await pool.query('SELECT owner_principal_id::text AS owner_principal_id, published_version_id::text AS published_version_id FROM blueprints WHERE id = $1', [parentId])).rows[0];
      if (parentRow && await this.hasDeleteStanding(parentId, parentRow.owner_principal_id ?? null, caller)) {
        const state = await this.deleteState(parentId, parentRow.published_version_id ?? null, pool, caller);
        if (!state.hasPublishedVersion && state.instantiationCount === 0) actions.push('delete');
      }
    }
    if (await can('blueprints:read','read')) {
      actions.push('history','ledger');
      if (['published','retired'].includes(version.status)) actions.push('export');
    }
    return actions;
  }
  async list(caller: BlueprintReader): Promise<any[]> {
    const read = blueprintScope(caller, 'blueprints:read');
    if (!read) requireBlueprintScope(caller, 'blueprints:use');
    const ownerSelect = read ? `, ${BLUEPRINT_OWNER_SELECT}` : '';
    const ownerJoin = read ? ` ${BLUEPRINT_OWNER_JOIN}` : '';
    const scope = authorizationRepository.listScope(caller.actor, 'blueprint', read ? 'read' : 'use');
    const condition = scope.render(1);
    const visible = this.instantiationVisibility(caller, condition.params.length + 1);
    const found = await pool.query(`SELECT b.id,b.key,b.published_version_id,b.owner_principal_id,v.version,v.status,v.author_principal_id,v.document${ownerSelect},
      COALESCE((SELECT COUNT(*)::int FROM blueprint_instantiations bi WHERE bi.blueprint_id=b.id AND ${visible.sql}),0) AS instantiation_count
      FROM ${scope.from}${ownerJoin} JOIN blueprint_versions v ON v.id=b.published_version_id
      WHERE ${condition.sql} AND v.status='published' ORDER BY b.key`, [...condition.params, ...visible.params]);
    let draftsRows: any[] = [];
    if (read && blueprintScope(caller, 'blueprints:write')) {
      const writable = authorizationRepository.listScope(caller.actor, 'blueprint', 'write');
      const writeCondition = writable.render(1);
      const draftVisible = this.instantiationVisibility(caller, writeCondition.params.length + 1);
      const drafts = await pool.query(`SELECT b.id,b.key,b.owner_principal_id,v.version,v.status,v.author_principal_id,v.document${ownerSelect},
        COALESCE((SELECT COUNT(*)::int FROM blueprint_instantiations bi WHERE bi.blueprint_id=b.id AND ${draftVisible.sql}),0) AS instantiation_count,
        EXISTS (SELECT 1 FROM blueprint_versions pv WHERE pv.blueprint_id=b.id AND pv.status='published') AS has_published
        FROM ${writable.from}${ownerJoin}
        JOIN LATERAL (SELECT version,status,author_principal_id,document FROM blueprint_versions WHERE blueprint_id=b.id ORDER BY version DESC LIMIT 1) v ON true
        WHERE b.published_version_id IS NULL AND ${writeCondition.sql} ORDER BY b.key`, [...writeCondition.params, ...draftVisible.params]);
      draftsRows = drafts.rows;
    }
    const allIds = [...found.rows, ...draftsRows].map(r => String(r.id));
    const adminIds = read && !this.isAgentCaller(caller) && blueprintScope(caller, 'blueprints:admin') && allIds.length > 0
      ? await authorizationRepository.authorizedIds(caller.actor, 'blueprint', allIds, 'admin')
      : new Set<string>();
    const deleteMeta = (r: any, hasPublished: boolean) => {
      if (!read) return {};
      const standing = this.isAccountOwnerWithWrite(r.owner_principal_id ?? null, caller) || adminIds.has(String(r.id));
      const instantiationCount = Number(r.instantiation_count ?? 0);
      const canDelete = standing && !hasPublished && instantiationCount === 0;
      const deleteBlockedReason = standing ? (hasPublished ? 'published' : instantiationCount > 0 ? 'instantiated' : null) : null;
      return { instantiationCount, canDelete, deleteBlockedReason };
    };
    const mapRow = (r: any, hasPublished: boolean, projection: 'read' | 'use') => ({
      id: r.id, key: r.key, version: r.version, status: r.status,
      ownerPrincipalId: read ? (r.owner_principal_id ?? null) : undefined,
      ...(read ? resolveBlueprintOwnerFields(r.owner_principal_id ?? null, r) : {}),
      authorPrincipalId: read ? r.author_principal_id : undefined,
      ...deleteMeta(r, hasPublished),
      ...this.describe(r.document),
      projection,
    });
    const published = found.rows.map(r => mapRow(r, true, read ? 'read' : 'use'));
    if (!read || !blueprintScope(caller, 'blueprints:write')) return published;
    return [...published, ...draftsRows.map(r => mapRow(r, Boolean(r.has_published), 'read'))].sort((a,b) => a.key.localeCompare(b.key));
  }
  describe(document: BlueprintDocument) {
    return { name: document.blueprint.name, summary: document.blueprint.summary, tags: document.blueprint.tags,
      parameters: document.parameters, references: document.references, target: { mode: document.target.mode, ...(document.target.allowExisting === true ? {allowExisting:true} : {}) },
      counts: { phases: document.phases.length, tasks: document.tasks.length + document.humanGates.length,
        reports: document.reports.length, humanGates: document.humanGates.length }, document };
  }
  async get(identifier: string, caller: BlueprintReader, version?: number): Promise<any> {
    const read = blueprintScope(caller, 'blueprints:read'); if (!read) requireBlueprintScope(caller, 'blueprints:use');
    const parent = await this.resolve(identifier, caller, read ? 'read' : 'use');
    const found = version === undefined
      ? await pool.query('SELECT * FROM blueprint_versions WHERE id=$1', [parent.published_version_id])
      : await pool.query('SELECT * FROM blueprint_versions WHERE blueprint_id=$1 AND version=$2', [parent.id, version]);
    const row = found.rows[0]; if (!row) return blueprintNotFound();
    if (!read && row.id !== parent.published_version_id) return blueprintNotFound();
    if (row.status === 'draft' || row.status === 'review') {
      if (!blueprintScope(caller, 'blueprints:write')) return blueprintNotFound();
      await this.resolve(identifier, caller, 'write');
    }
    let readDeleteMeta: Record<string, unknown> = {};
    let canDelete = false;
    if (read) {
      const [standing, state, ownerRow] = await Promise.all([
        this.hasDeleteStanding(parent.id, parent.owner_principal_id ?? null, caller),
        this.deleteState(parent.id, parent.published_version_id ?? null, pool, caller),
        parent.owner_principal_id
          ? pool.query(
              `SELECT ${BLUEPRINT_OWNER_SELECT}
                 FROM principals bp_owner
                 LEFT JOIN groups bp_owner_group ON bp_owner_group.id = bp_owner.id AND bp_owner.kind = 'group'
                WHERE bp_owner.id = $1`,
              [parent.owner_principal_id],
            ).then((res) => res.rows[0])
          : Promise.resolve(undefined),
      ]);
      canDelete = standing && !state.hasPublishedVersion && state.instantiationCount === 0;
      const deleteBlockedReason = standing
        ? (state.hasPublishedVersion ? 'published' : state.instantiationCount > 0 ? 'instantiated' : null)
        : null;
      readDeleteMeta = {
        ownerPrincipalId: parent.owner_principal_id ?? null,
        ...resolveBlueprintOwnerFields(parent.owner_principal_id ?? null, ownerRow),
        statusNote: row.status_note,
        authorPrincipalId: row.author_principal_id,
        instantiationCount: state.instantiationCount,
        hasPublishedVersion: state.hasPublishedVersion,
        canDelete,
        deleteBlockedReason,
      };
    }
    return { id: parent.id, key: parent.key, version: row.version, status: row.status,
      contentSha256: row.content_sha256, identitySha256: row.identity_sha256,
      ...readDeleteMeta,
      ...this.describe(row.document), projection: read ? 'read' : 'use', availableActions: await this.availableActions(parent.id, row, caller, { canDelete }),
      // Card e8abb985 OL-2c (design §2.3): a draft or review version is a holder; its role
      // entries are judged against each Connector's current version, for this reader (C2, C3).
      ...(row.status === 'draft' || row.status === 'review'
        ? await draftDriftFields(pool, validateBlueprintDocument(row.document, this.bodyConfiguration), caller.actor)
        : {}) };
  }
  async versions(identifier: string, caller: BlueprintReader) {
    requireBlueprintScope(caller, 'blueprints:read'); const parent = await this.resolve(identifier, caller, 'read');
    let drafts = false;
    if (blueprintScope(caller, 'blueprints:write')) {
      const allowed = await authorizationRepository.authorizedIds(caller.actor, 'blueprint', [parent.id], 'write'); drafts = allowed.has(parent.id);
    }
    return (await pool.query(`SELECT version,status,status_note,content_sha256,identity_sha256,status_changed_at,author_principal_id
      FROM blueprint_versions WHERE blueprint_id=$1 AND ($2 OR status IN ('published','retired')) ORDER BY version DESC`, [parent.id, drafts])).rows;
  }
  /**
   * Card e8abb985 OL-4 (Amendment 1 A4): `options.transaction` runs the draft
   * save inside the CALLER's transaction (the bulk remap's all-or-nothing);
   * without it the save keeps its own transaction, as before.
   */
  async save(caller: BlueprintReader, input: unknown, identifier?: string, editVersion?: number, options: { transaction?: PoolClient } = {}) {
    const validatedOut: { document?: BlueprintDocument } = {};
    const saved = await this.store(caller, input, identifier, editVersion, undefined, false, options.transaction, validatedOut);
    // Card e8abb985 OL-2c (V-199): judge the validated/stored document identically to `get`.
    if (saved.status !== 'draft' || !validatedOut.document) return saved;
    return { ...saved, ...(await draftDriftFields(options.transaction ?? pool, validatedOut.document, caller.actor)) };
  }
  /**
   * Card e8abb985 OL-3 (design v0.2 §2.3, §5): the draft and review versions
   * this caller may see - `blueprints:write` and write on the Blueprint, the
   * rule `get` admits a draft by; `admitted` is the caller's own narrowing, so
   * an unadmitted Blueprint is neither judged nor counted - each judged against
   * its Connectors' CURRENT versions for this reader (an unreadable Connector is
   * not judged at all, C2). The document never leaves the registry: only the
   * role entries' findings do, with no held value (C3). Entries checked at
   * setup ({{…}}) are not findings.
   */
  async driftHolders(
    q: Queryable,
    actor: AuthorizationActor,
    admitted: (blueprintIds: string[]) => Promise<Set<string>>,
  ): Promise<BlueprintDriftHolder[]> {
    if (!authorizationService.authorizeRoute(actor, 'blueprints:write').allowed) return [];
    const found = await q.query(
      `SELECT b.id::text AS id, b.key, v.id::text AS version_id, v.version, v.status, v.document
         FROM blueprint_versions v
         JOIN blueprints b ON b.id = v.blueprint_id
        WHERE v.status IN ('draft', 'review')
        ORDER BY b.key, v.version`,
    );
    const allowed = await admitted([...new Set(found.rows.map((r) => String(r.id)))]);
    const out: BlueprintDriftHolder[] = [];
    for (const row of found.rows) {
      if (!allowed.has(String(row.id))) continue;
      const marks = (await executionDriftService.judgeBlueprintDocument(q, row.document, actor))
        .filter((m) => !m.checkedAtSetup && m.classes.length > 0);
      if (marks.length === 0) continue;
      const name = (row.document as { blueprint?: { name?: unknown } } | null)?.blueprint?.name;
      out.push({
        blueprintId: String(row.id),
        key: String(row.key),
        versionId: String(row.version_id),
        version: Number(row.version),
        status: String(row.status) as 'draft' | 'review',
        name: typeof name === 'string' && name.length > 0 ? name : String(row.key),
        marks,
      });
    }
    return out;
  }
  async importDocument(caller: BlueprintReader, input: unknown, rename?: string) {
    // Design 2.2 + BP-FIX: preserves document fields except explicit key rename
    // and server-stamped 'imported' provenance. An imported snapshot reached N in
    // its source history; do not fabricate local predecessor rows or reset N.
    return this.store(caller, input, undefined, undefined, rename, true);
  }
  private async store(caller: BlueprintReader, input: unknown, identifier?: string, editVersion?: number, rename?: string, importedSnapshot = false, transaction?: PoolClient, validatedOut?: { document?: BlueprintDocument }) {
    requireBlueprintScope(caller, 'blueprints:write');
    if (!caller.actor.principalId) throw new BlueprintError(403, 'PRINCIPAL_REQUIRED', 'A resolved Principal is required');
    let document = validateBlueprintDocument(input, this.bodyConfiguration);
    if (rename !== undefined) document = validateBlueprintDocument({ ...document, blueprint: { ...document.blueprint, key: rename } }, this.bodyConfiguration);
    const client = transaction ?? await pool.connect(); const owns = !transaction;
    try {
      if (owns) await client.query('BEGIN');
      const stampedProvenance = await resolveBlueprintProvenance(caller, client, importedSnapshot);
      if (document.blueprint.provenance !== stampedProvenance) {
        document = validateBlueprintDocument({ ...document, blueprint: { ...document.blueprint, provenance: stampedProvenance } }, this.bodyConfiguration);
      }
      const digest = blueprintDigests(document);
      let parent: any;
      if (identifier) parent = await this.resolve(identifier, caller, 'write', client, true);
      else {
        const inserted = await client.query(`INSERT INTO blueprints(key,created_by_principal_id,owner_principal_id)
          VALUES($1,$2,(WITH RECURSIVE up AS (
            SELECT id, kind, parent_principal_id, legacy_identity, 0 AS depth FROM principals WHERE id=$2
            UNION ALL
            SELECT p.id, p.kind, p.parent_principal_id, p.legacy_identity, up.depth + 1 FROM principals p JOIN up ON p.id=up.parent_principal_id WHERE up.depth < 16
          ) SELECT id FROM up WHERE kind='human' AND parent_principal_id IS NULL AND NOT legacy_identity ORDER BY depth DESC LIMIT 1))
          ON CONFLICT(key) DO NOTHING RETURNING *`, [document.blueprint.key, caller.actor.principalId]);
        if (!inserted.rows[0]) throw new BlueprintError(409, 'BLUEPRINT_KEY_IN_USE', 'Blueprint key is already in use; choose an explicit rename');
        parent = inserted.rows[0];
      }
      if (document.blueprint.key !== parent.key) throw new BlueprintError(422, 'BLUEPRINT_KEY_MISMATCH', 'Version key must match the Blueprint');
      if (editVersion !== undefined) {
        const current = await client.query('SELECT * FROM blueprint_versions WHERE blueprint_id=$1 AND version=$2 FOR UPDATE', [parent.id, editVersion]);
        if (!current.rows[0]) return blueprintNotFound();
        if (current.rows[0].status !== 'draft') throw new BlueprintError(409, 'BLUEPRINT_VERSION_IMMUTABLE', 'Only a draft version is editable');
        if (document.blueprint.version !== editVersion) throw new BlueprintError(422, 'BLUEPRINT_VERSION_MISMATCH', 'Version number must match');
        await client.query(`UPDATE blueprint_versions SET document=$3,content_sha256=$4,identity_sha256=$5,author_principal_id=$6
          WHERE blueprint_id=$1 AND version=$2`, [parent.id, editVersion, document, digest.contentSha256, digest.identitySha256, caller.actor.principalId]);
      } else {
        const next = await client.query('SELECT COALESCE(MAX(version),0)+1 AS version FROM blueprint_versions WHERE blueprint_id=$1', [parent.id]);
        if (!importedSnapshot && document.blueprint.version !== next.rows[0].version) throw new BlueprintError(422, 'BLUEPRINT_VERSION_MISMATCH', 'Document must carry the next monotonic version');
        await client.query(`INSERT INTO blueprint_versions(blueprint_id,version,document,content_sha256,identity_sha256,author_principal_id)
          VALUES($1,$2,$3,$4,$5,$6)`, [parent.id, document.blueprint.version, document, digest.contentSha256, digest.identitySha256, caller.actor.principalId]);
      }
      await auditService.record({ action: importedSnapshot ? 'blueprint.import' : editVersion ? 'blueprint.version.edit' : 'blueprint.version.create', actor: caller.audit,
        resourceType: 'blueprint', resourceId: parent.id, metadata: { version: document.blueprint.version } }, client);
      if (owns) await client.query('COMMIT');
      if (validatedOut) validatedOut.document = document;
      return { id: parent.id, key: parent.key, ownerPrincipalId: parent.owner_principal_id ?? null, version: document.blueprint.version, status: 'draft', ...digest };
    } catch (error) { if (owns) await client.query('ROLLBACK'); throw error; } finally { if (owns) client.release(); }
  }
  async transition(identifier: string, version: number, act: 'submit' | 'withdraw' | 'reject' | 'publish' | 'retire', caller: BlueprintReader, note?: string, options: { transaction?: PoolClient; auditMetadata?: Record<string, unknown> } = {}) {
    if (!caller.actor.principalId) throw new BlueprintError(403,'PRINCIPAL_REQUIRED','A resolved Principal is required');
    const admin = ['reject','publish','retire'].includes(act); requireBlueprintScope(caller, admin ? 'blueprints:admin' : 'blueprints:write');
    if (admin && (caller.actor.delegation?.links[0]?.kind === 'agent' || caller.actor.role === 'agent')) throw new BlueprintError(403, 'BLUEPRINT_AGENT_ADMIN_REFUSED', 'Agent-layer principals cannot administer Blueprint publication');
    if (act === 'reject' && (typeof note !== 'string' || !note.trim() || note.length > 2000)) throw new BlueprintError(422, 'BLUEPRINT_NOTE_REQUIRED', 'A rejection note of 1..2000 characters is required');
    const client = options.transaction ?? await pool.connect(); const owns = !options.transaction;
    try {
      if (owns) await client.query('BEGIN'); const parent = await this.resolve(identifier, caller, admin ? 'admin' : 'write', client, true);
      const found = await client.query('SELECT * FROM blueprint_versions WHERE blueprint_id=$1 AND version=$2 FOR UPDATE', [parent.id, version]);
      const row = found.rows[0]; if (!row) return blueprintNotFound();
      const required = { submit: 'draft', withdraw: 'review', reject: 'review', publish: 'review', retire: 'published' }[act];
      if (row.status !== required) throw new BlueprintError(409, 'BLUEPRINT_VERSION_STATE', `Required version state: ${required}`);
      if (act === 'publish') {
        const [authorRoot, callerRoot] = await Promise.all([
          lineageAccount(row.author_principal_id, client),
          lineageAccount(caller.actor.principalId, client),
        ]);
        if (authorRoot === callerRoot) throw new BlueprintError(403, 'BLUEPRINT_SELF_REVIEW_REFUSED', 'Publication requires independent judgement');
      }
      if (act === 'withdraw' && row.author_principal_id !== caller.actor.principalId) throw new BlueprintError(403, 'BLUEPRINT_AUTHOR_REQUIRED', 'Only the author may withdraw a version');
      validateBlueprintDocument(row.document, this.bodyConfiguration);
      if (act === 'submit' && row.document.tasks.length + row.document.humanGates.length === 0) {
        throw new BlueprintError(422, 'BLUEPRINT_EMPTY_PLAN', 'Add at least one Task before submitting this Blueprint for review', 'tasks');
      }
      let superseded: number | null = null;
      if (act === 'publish') {
        await client.query('UPDATE blueprints SET published_version_id=$2 WHERE id=$1', [parent.id, row.id]);
        if (parent.published_version_id) {
          const previous = await client.query(`UPDATE blueprint_versions SET status='retired',status_note=$2,status_changed_at=now()
            WHERE id=$1 RETURNING version`, [parent.published_version_id, `superseded by version ${version}`]);
          superseded = previous.rows[0]?.version ?? null;
        }
      } else if (act === 'retire') await client.query('UPDATE blueprints SET published_version_id=NULL WHERE id=$1', [parent.id]);
      const status = { submit: 'review', withdraw: 'draft', reject: 'draft', publish: 'published', retire: 'retired' }[act];
      await client.query('UPDATE blueprint_versions SET status=$2,status_note=$3,status_changed_at=now() WHERE id=$1', [row.id, status, note?.trim() || null]);
      await auditService.record({ action: `blueprint.${act}`, actor: caller.audit, resourceType: 'blueprint', resourceId: parent.id,
        metadata: { version, superseded_version: superseded, status, ...(options.auditMetadata ?? {}) } }, client);
      if (owns) await client.query('COMMIT'); return { id: parent.id, version, status, supersededVersion: superseded };
    } catch (error) { if (owns) await client.query('ROLLBACK'); throw error; } finally { if (owns) client.release(); }
  }
  async changeOwner(
    identifier: string,
    input: { ownerPrincipalId: unknown; reason: unknown },
    caller: BlueprintReader,
    standing: GroupTransferStanding,
  ): Promise<{ changed: boolean; blueprint: { id: string; key: string; ownerPrincipalId: string | null } }> {
    requireBlueprintScope(caller, 'blueprints:admin');
    if (!caller.actor.principalId) throw new BlueprintError(403, 'PRINCIPAL_REQUIRED', 'A resolved Principal is required');
    if (caller.actor.role === 'agent' || caller.actor.delegation?.links[0]?.kind === 'agent') {
      throw new BlueprintError(403, 'BLUEPRINT_AGENT_ADMIN_REFUSED', 'Agent-layer principals cannot administer Blueprint ownership');
    }
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!input || typeof input.ownerPrincipalId !== 'string' || !UUID.test(input.ownerPrincipalId)) {
      throw new BlueprintError(422, 'INVALID_BLUEPRINT_OWNER', 'ownerPrincipalId must be an active person Account or Group', 'ownerPrincipalId');
    }
    if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 2000) {
      throw new BlueprintError(422, 'INVALID_BLUEPRINT_VALUE', 'reason must be a non-blank string of at most 2000 characters', 'reason');
    }
    const targetId = input.ownerPrincipalId.toLowerCase();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query(
        'SELECT id::text AS id, key, owner_principal_id::text AS owner FROM blueprints WHERE id::text = $1 OR key = $1 ORDER BY id LIMIT 2 FOR UPDATE',
        [identifier],
      );
      if (found.rows.length !== 1) return blueprintNotFound();
      const row = found.rows[0];
      const point = await authorizationRepository.authorizePoint(caller.actor, 'blueprint', row.id, 'admin');
      if (!point.allowed) return blueprintNotFound();
      const previous: string | null = row.owner ?? null;
      const evidence = await groupOwnershipStandingTest(client, {
        objectType: 'blueprint',
        objectId: String(row.id).toLowerCase(),
        currentOwnerId: previous,
        targetOwnerId: targetId,
        standing,
        audit: caller.audit,
        auditAction: 'blueprint.owner.change',
      });
      const person = await client.query(
        `SELECT id FROM principals WHERE id = $1 AND kind = 'human' AND status = 'active'
           AND parent_principal_id IS NULL AND NOT legacy_identity FOR SHARE`,
        [targetId],
      );
      if (person.rows.length !== 1) {
        const group = evidence
          ? await client.query(`SELECT id FROM principals WHERE id = $1 AND kind = 'group' AND status = 'active' FOR SHARE`, [targetId])
          : { rows: [] };
        if (group.rows.length !== 1) {
          throw new BlueprintError(422, 'INVALID_BLUEPRINT_OWNER', 'The owner must be an active person Account or an active Group', 'ownerPrincipalId');
        }
      }
      if (previous === targetId) {
        await client.query('COMMIT');
        return { changed: false, blueprint: { id: String(row.id), key: String(row.key), ownerPrincipalId: previous } };
      }
      await client.query('UPDATE blueprints SET owner_principal_id = $2 WHERE id = $1', [row.id, targetId]);
      await auditService.record({
        action: 'blueprint.owner.change',
        actor: caller.audit,
        resourceType: 'blueprint',
        resourceId: String(row.id),
        metadata: {
          oldOwnerPrincipalId: previous,
          newOwnerPrincipalId: targetId,
          reason: input.reason.trim(),
          ...groupTransferAuditFields(evidence),
        },
      }, client);
      await client.query('COMMIT');
      return { changed: true, blueprint: { id: String(row.id), key: String(row.key), ownerPrincipalId: targetId } };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async delete(identifier: string, caller: BlueprintReader): Promise<{ id: string; key: string }> {
    if (!caller.actor.principalId) throw new BlueprintError(403, 'PRINCIPAL_REQUIRED', 'A resolved Principal is required');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query(
        `SELECT id::text AS id, key, owner_principal_id::text AS owner_principal_id,
                published_version_id::text AS published_version_id
           FROM blueprints
          WHERE id::text = $1 OR key = $1
          ORDER BY id
          LIMIT 2
          FOR UPDATE`,
        [identifier],
      );
      if (found.rows.length !== 1) return blueprintNotFound();
      const row = found.rows[0];
      const standing = await this.hasDeleteStanding(row.id, row.owner_principal_id ?? null, caller, client);
      if (!standing) {
        const canRead = (await authorizationRepository.authorizedIds(caller.actor, 'blueprint', [row.id], 'read', client)).has(row.id);
        if (!canRead) return blueprintNotFound();
        const publicCheck = await client.query(
          `SELECT 1 FROM blueprint_versions WHERE blueprint_id = $1 AND status IN ('published', 'retired') LIMIT 1`,
          [row.id],
        );
        if (row.published_version_id === null && publicCheck.rows.length === 0) {
          const canWrite = blueprintScope(caller, 'blueprints:write')
            && (await authorizationRepository.authorizedIds(caller.actor, 'blueprint', [row.id], 'write', client)).has(row.id);
          if (!canWrite) return blueprintNotFound();
        }
        throw new BlueprintError(403, 'BLUEPRINT_DELETE_FORBIDDEN', 'Only the Blueprint owner or an administrator may delete a Blueprint');
      }
      const state = await this.deleteState(row.id, row.published_version_id ?? null, client);
      if (state.hasPublishedVersion) {
        throw new BlueprintError(
          409,
          'BLUEPRINT_PUBLISHED_DELETE_REFUSED',
          'Published Blueprints cannot be deleted; retire all published versions first',
        );
      }
      if (state.instantiationCount > 0) {
        throw new BlueprintError(
          409,
          'BLUEPRINT_HAS_INSTANTIATIONS',
          'Blueprints with existing instantiations cannot be deleted',
        );
      }
      const versionRows = await client.query(
        `SELECT version, status FROM blueprint_versions WHERE blueprint_id = $1 ORDER BY version ASC`,
        [row.id],
      );
      await client.query('UPDATE blueprints SET published_version_id = NULL WHERE id = $1', [row.id]);
      await client.query('DELETE FROM blueprint_versions WHERE blueprint_id = $1', [row.id]);
      await client.query("DELETE FROM grants WHERE resource_type = 'blueprint' AND resource_id = $1", [row.id]);
      await client.query('DELETE FROM blueprints WHERE id = $1', [row.id]);
      await auditService.record({
        action: 'blueprint.delete',
        actor: caller.audit,
        resourceType: 'blueprint',
        resourceId: row.id,
        metadata: {
          key: row.key,
          deletedVersionCount: versionRows.rows.length,
          deletedVersions: versionRows.rows.map((v: any) => ({ version: Number(v.version), status: String(v.status) })),
        },
      }, client);
      await client.query('COMMIT');
      return { id: row.id, key: row.key };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async export(identifier: string, version: number, caller: BlueprintReader): Promise<string> {
    requireBlueprintScope(caller, 'blueprints:read');
    const result = await this.get(identifier, caller, version);
    if (!['published', 'retired'].includes(result.status)) throw new BlueprintError(409, 'BLUEPRINT_NOT_PUBLISHED', 'Only reviewed published content is exportable');
    return stableBlueprintJson(validateBlueprintDocument(result.document, this.bodyConfiguration));
  }
}
