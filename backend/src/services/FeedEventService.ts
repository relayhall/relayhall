/**
 * FeedEventService — RH-P3.C1, the cursor event feed core.
 *
 * Strategy 4e40f06f §2.6: one authoritative "everything since cursor X"
 * mechanism over work objects. Emission happens INSIDE the emitting write's
 * transaction (an event is visible exactly when its object change is), and is
 * serialized with `pg_advisory_xact_lock` so the BIGSERIAL cursor is monotone
 * in COMMIT order — without the lock, two concurrent writers can take cursors
 * 100 and 101 and commit in the other order, and a reader already past 101
 * silently loses 100 forever, which an authoritative feed must never do. The
 * cost is a short critical section per event-emitting transaction; board
 * write rates are human/agent scale, and the trade-off is documented on the
 * migration.
 *
 * Events carry identity and emission-time ownership metadata, never content
 * (authority travels in the pull). Deletion tombstones and ACL-change events
 * are content-free by CHECK constraint. Names are vocabulary §6 dotted
 * `<singular>.<past-tense>`.
 */
import { Pool, type PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { authorizationService, AuthorizationActor } from './AuthorizationService';
import { authorizationRepository } from './AuthorizationRepository';
import type { GrantResourceType } from './GrantService';
import { groupOwnerCondition } from '../utils/groupOwnerCondition';
import { applyGatewayFeedPayload } from '../utils/gatewayOboContext';
import { ADMINISTRATOR_ROLES, isLoginSessionKind } from '../utils/administratorSession';
import { scopesSatisfy } from '../utils/scopeMap';
import { approvalSelfScopeCondition } from '../utils/approvalSelfScope';
import { currentBulkBatchId } from '../utils/bulkBatchContext';

/** A recorded owner value the Group-owner basis may test (the column is a uuid; a legacy text value never is a Group). */
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type FeedObjectType = 'task' | 'phase' | 'project' | 'report' | 'skill' | 'personality' | 'service' | 'approval';

/**
 * The transaction handle an emission rides on — structural, so every service's
 * transaction shape qualifies (pg PoolClient, PhaseService's Queryable). The
 * contract is behavioral: it MUST be the open transaction of the write the
 * event describes.
 */
export interface FeedEmitClient {
  query: (queryText: string, values?: any[]) => Promise<any>;
}

export interface FeedEventInput {
  name: string;
  objectType: FeedObjectType;
  objectId: string;
  actorPrincipalId?: string | null;
  actorHandle?: string | null;
  projectId?: string | null;
  ownerPrincipalId?: string | null;
  /**
   * Emission-time record that the object was visible to every authenticated
   * reader (e.g. a global Skill). Lets the tombstone reach the audience that
   * could see the object while it lived (round 1, F4).
   */
  globallyVisible?: boolean;
  /** Optional batch UUID grouping multi-Task archive/restore/batch events. */
  bulkBatchId?: string | null;
  /** Light, content-free extras. Never titles, notes, bodies. */
  payload?: Record<string, unknown>;
}

export interface FeedEvent {
  cursor: string;
  name: string;
  objectType: FeedObjectType;
  objectId: string;
  occurredAt: string;
  actorPrincipalId: string | null;
  actorHandle: string | null;
  projectId: string | null;
  ownerPrincipalId: string | null;
  payload: Record<string, unknown>;
}

/**
 * Who acted, as a writer that has a request (or a TaskActor) knows it. Card
 * 5854f0d6 (Notifications and Timeline design section 4.3): every emit the
 * Timeline shows passes the acting principal where the writer has one, so the
 * person filter finds the row.
 */
export interface FeedActorRef {
  principalId?: string | null;
  handle?: string | null;
}

/** The feed's actor columns for `actor`: a value that is not a principal UUID
 * records NULL (the column is a foreign key), never a guess from a handle. */
export function feedActorFields(actor?: FeedActorRef | null): { actorPrincipalId: string | null; actorHandle: string | null } {
  const id = actor?.principalId && UUID_SHAPE.test(actor.principalId) ? actor.principalId : null;
  return { actorPrincipalId: id, actorHandle: actor?.handle ?? null };
}

/** Resolve an explicit or audit actor handle, suppressing blank or `'unknown'` sentinels. */
export function resolveFeedActorHandle(actorHandle?: unknown, auditHandle?: unknown): string | null {
  for (const candidate of [actorHandle, auditHandle]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (trimmed.length > 0 && trimmed !== 'unknown') return trimmed;
  }
  return null;
}

const DOTTED = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Object types whose LIVE authorization predicate inherits parent-Project
 * authority (AuthorizationRepository: today Phase alone). Only these may use
 * Project read authorization as a transition-delivery basis — a Task or
 * Report is claimant/author/visibility/grant-scoped, so a parent-Project
 * reader was never entitled to a private child, and its tombstone must stay
 * concealed: content-free is not identity-free (round 4, F1).
 */
const PROJECT_INHERITING_TYPES: ReadonlySet<string> = new Set(['phase']);

export class FeedEventService {
  constructor(private readonly pool: Pool = defaultPool) {}

  /**
   * Resolve a verified-identity string (a principal UUID or a handle such as
   * 'service_account') to the principal UUID the feed's owner_principal_id
   * column requires. String SHAPE is never trusted as identity: handles may
   * themselves be UUID-shaped, so a UUID-shaped value must first PROVE a
   * matching principals.id, and otherwise resolves like any other handle —
   * guessing from shape would deliver one principal's transition metadata to
   * whoever owns the colliding UUID (round 2, F1). Unknown values record
   * NULL; provenance stays on the emitting row. The lookup MUST ride the
   * emitting write's own transaction client.
   */
  async resolveOwnerPrincipalUuid(
    client: FeedEmitClient,
    actorId: string | null | undefined,
  ): Promise<string | null> {
    if (!actorId) return null;
    if (UUID_SHAPE.test(actorId)) {
      const byId = await client.query('SELECT id FROM principals WHERE id = $1', [actorId]);
      if (byId.rows[0]?.id) return byId.rows[0].id;
    }
    const byHandle = await client.query('SELECT id FROM principals WHERE handle = $1', [actorId]);
    return byHandle.rows[0]?.id ?? null;
  }

  /**
   * Append one event inside the caller's transaction. The caller MUST pass
   * the transaction client of the write the event describes — emitting on the
   * pool would let the event commit while the write rolls back (or vice
   * versa), and the feed would lie.
   */
  async emit(client: FeedEmitClient, event: FeedEventInput): Promise<void> {
    if (!DOTTED.test(event.name)) {
      throw new Error(`Feed event name must be dotted <singular>.<past-tense>: ${event.name}`);
    }
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('feed_events'))`);
    // 091_feed_events.sql (`feed_events_tombstones_content_free`) requires
    // `payload = '{}'::jsonb` on `.deleted` tombstones and `.acl_changed` events.
    const isContentFreeTransition = event.name.endsWith('.deleted') || event.name.endsWith('.acl_changed');
    const payload = isContentFreeTransition ? (event.payload ?? {}) : applyGatewayFeedPayload(event.payload);
    await client.query(
      `INSERT INTO feed_events
         (name, object_type, object_id, actor_principal_id, actor_handle,
          project_id, owner_principal_id, globally_visible, payload, bulk_batch_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        event.name,
        event.objectType,
        event.objectId,
        event.actorPrincipalId ?? null,
        event.actorHandle ?? null,
        event.projectId ?? null,
        event.ownerPrincipalId ?? null,
        event.globallyVisible === true,
        JSON.stringify(payload),
        event.bulkBatchId ?? currentBulkBatchId(event.name),
      ],
    );
  }

  /**
   * Append a batch of events inside the caller's transaction under a single
   * `pg_advisory_xact_lock` at the end of a bulk chunk so domain row locks
   * always precede the feed lock (topological lock order, preventing 40P01).
   */
  async emitBatch(client: FeedEmitClient, events: readonly FeedEventInput[]): Promise<void> {
    if (events.length === 0) return;
    for (const event of events) {
      if (!DOTTED.test(event.name)) {
        throw new Error(`Feed event name must be dotted <singular>.<past-tense>: ${event.name}`);
      }
    }
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('feed_events'))`);
    for (const event of events) {
      const isContentFreeTransition = event.name.endsWith('.deleted') || event.name.endsWith('.acl_changed');
      const payload = isContentFreeTransition ? (event.payload ?? {}) : applyGatewayFeedPayload(event.payload);
      await client.query(
        `INSERT INTO feed_events
           (name, object_type, object_id, actor_principal_id, actor_handle,
            project_id, owner_principal_id, globally_visible, payload, bulk_batch_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          event.name,
          event.objectType,
          event.objectId,
          event.actorPrincipalId ?? null,
          event.actorHandle ?? null,
          event.projectId ?? null,
          event.ownerPrincipalId ?? null,
          event.globallyVisible === true,
          JSON.stringify(payload),
          event.bulkBatchId ?? currentBulkBatchId(event.name),
        ],
      );
    }
  }

  /**
   * The feed read: everything after `cursor`, grant-scoped against the
   * CALLING principal at query time (strategy §2.6.2 — every consumer, not
   * only ingesters).
   *
   * Authorization is two-tier because tombstones must outlive their objects
   * ("delivered only to parties entitled to the object either before or
   * after the change"):
   *   1. an id-INDEPENDENT reader (root/administrator — the probe carries no
   *      principal fields, so no id-specific basis can fire) sees everything;
   *   2. a scoped reader sees an ORDINARY lifecycle event iff the LIVE object
   *      authorizes read for them right now (the shared batched predicate) —
   *      current-state authorization only, so a former owner learns nothing
   *      after a transfer or revocation (round 1, F3). TRANSITION events
   *      (deletion tombstones, ACL changes — content-free by constraint)
   *      additionally accept the event's emission-time metadata: the recorded
   *      entitlement principal (owner, or the grantee an ACL change affected
   *      — round 2, F3), a CURRENT grant covering (object_type, object_id) exactly
   *      or by typed-NULL wildcard, CURRENT read authorization on the
   *      recorded parent Project for object types whose live predicate
   *      inherits Project authority (Phase — round 4, F1), or the recorded
   *      globally-visible flag for any authenticated reader (shared Skills) —
   *      all evaluated even when the object row is gone (round 1, F4).
   *      Per-consumer delivered-set tracking stays a named, unimplemented
   *      seam (C5 ruling).
   */
  async listSince(
    actor: AuthorizationActor,
    cursor: string | number,
    limit = 200,
    options: FeedReadOptions = {},
  ): Promise<FeedPage> {
    const after = String(cursor ?? '0').match(/^\d+$/) ? String(cursor) : '0';
    const pageSize = Math.min(Math.max(Number(limit) || 200, 1), 500);

    if (options.basis === 'scanned') {
      const rows = await this.readAfter(after, pageSize);
      const nextCursor = rows.length > 0 ? String(rows[rows.length - 1].cursor) : after;
      const events = await this.admitRows(actor, rows);
      return { events, nextCursor, scannedThrough: nextCursor };
    }

    // Card bb88d00b (the page-before-hide class): ADMIT IN THE QUERY. The page
    // used to be the next `pageSize` rows of the whole ledger, narrowed
    // afterwards, so it came back short whenever hidden events came first, and
    // its `nextCursor` was the position of the last row READ: a hidden event's
    // cursor whenever the page ended on one. Now the feed's read rule is ONE
    // conjunct of the page query (`admittedPredicate`), so the page is the next
    // `pageSize` ADMITTED events, cut by PostgreSQL in one statement, and
    // `nextCursor` is the cursor of the last event RETURNED, or the caller's own
    // cursor when none is: a value the caller already holds. Round 2 (V-79 B1):
    // no batch loop, so neither the query count nor any timeout depends on how
    // many hidden events lie ahead; every arm is an UNCORRELATED set (a hashed
    // subplan), so a hidden row costs a probe, not a subquery. `scannedThrough`
    // (the ledger head in the same snapshot when the page is not full) is a
    // server-side bookmark only, never a response.
    const params: unknown[] = [after];
    const admitted = this.admittedPredicate(actor, params);
    params.push(pageSize);
    // One statement, one snapshot: the ledger head rides beside the page (a
    // row even when the page is empty), for the server-side bookmark only.
    const result = await this.readOnlyWithoutJit(
      `SELECT ledger.head::text AS ledger_head, page.*
         FROM (SELECT max(cursor) AS head FROM feed_events) ledger
         LEFT JOIN LATERAL (
           SELECT fe.cursor, fe.name, fe.object_type, fe.object_id, fe.occurred_at,
                  fe.actor_principal_id, fe.actor_handle, fe.project_id, fe.owner_principal_id,
                  fe.globally_visible, fe.payload
             FROM feed_events fe
            WHERE fe.cursor > $1::bigint
              AND (${admitted})
            ORDER BY fe.cursor
            LIMIT $${params.length}
         ) page ON TRUE
        ORDER BY page.cursor`,
      params,
    );
    const head = result.rows[0]?.ledger_head ?? null;
    const rows = (result.rows as FeedRow[]).filter((row) => row.cursor !== null && row.cursor !== undefined);
    const nextCursor = rows.length > 0 ? String(rows[rows.length - 1].cursor) : after;
    const full = rows.length >= pageSize;
    const scannedThrough = !full && head && BigInt(head) > BigInt(nextCursor) ? String(head) : nextCursor;
    return { events: rows.map(toFeedEvent), nextCursor, scannedThrough };
  }

  /**
   * The page statement never JIT-compiles (the Report narrowing's rule, row
   * 2086773 in `ReportVisibility`): its ESTIMATED cost carries every arm's
   * shared predicate and passes PostgreSQL's default JIT thresholds, and on a
   * seeded board the compile took about 7 s for a statement that runs in
   * well under one. So it runs in its own READ ONLY transaction with
   * `SET LOCAL jit = off`, never pool-global state. A double without
   * `connect` (the unit drills) is queried directly.
   */
  private async readOnlyWithoutJit(text: string, params: unknown[]): Promise<{ rows: any[] }> {
    const source = this.pool as unknown as { connect?: () => Promise<PoolClient>; query: Pool['query'] };
    if (typeof source.connect !== 'function') return source.query(text, params as any[]) as unknown as { rows: any[] };
    const client = await source.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN READ ONLY');
      await client.query('SET LOCAL jit = off');
      const result = await client.query(text, params as any[]);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollback) {
        broken = rollback instanceof Error ? rollback : new Error('FEED_READ_CONNECTION_BROKEN');
      }
      throw error;
    } finally {
      client.release(broken);
    }
  }

  /**
   * THE FEED'S READ RULE AS ONE SQL CONJUNCT over `feed_events fe` (card
   * bb88d00b round 2). The same rule `admittedRows` applies row by row (the
   * server-side bookmarks still use that form); a live parity drill
   * (`pageBeforeHideHubFeedLive`) proves the two admit the same events for
   * root, an administrator, a session, a Connector bearer and a Group member
   * over every arm. Every arm is an uncorrelated set, so PostgreSQL computes
   * each once per statement and a hidden row costs a hash probe:
   *   - `service`: the recorded owner is the caller (F9-B3);
   *   - `approval`: a login session that is not a CLI session, and the
   *     approval is in its self scope (E1058; blanket readers skip the scope);
   *   - blanket readers (id-independent read): every other event;
   *   - otherwise the LIVE object authorizes read (the shared list scope of
   *     its type), or, for a TRANSITION event only (`.deleted`,
   *     `.acl_changed`): globally visible to an authenticated caller, the
   *     recorded owner is the caller or a Group it is an active member of, a
   *     Phase whose recorded Project the caller reads, or a current read grant
   *     on the object (exact or typed-null wildcard, direct or by Group).
   */
  private admittedPredicate(actor: AuthorizationActor, params: unknown[]): string {
    const bind = (value: unknown): string => { params.push(value); return `$${params.length}`; };
    const me = actor.principalId && UUID_SHAPE.test(String(actor.principalId)) ? String(actor.principalId) : null;
    const approvalSessionAllowed = Boolean(
      actor.principalId
      && isLoginSessionKind(actor.authMethod ?? undefined)
      && actor.authMethod !== 'cli_session',
    );
    const meParam = me ? bind(me) : null;
    const serviceOwner = meParam ? `fe.owner_principal_id = ${meParam}::uuid` : 'FALSE';
    const blanket = authorizationService.authorizeResource(
      actor, 'read', { type: 'task', id: '00000000-0000-4000-8000-000000000000' }, [],
    ).allowed;
    if (blanket) {
      return `(CASE WHEN fe.object_type = 'service' THEN ${serviceOwner}
                    WHEN fe.object_type = 'approval' THEN ${approvalSessionAllowed ? 'TRUE' : 'FALSE'}
                    ELSE TRUE END)`;
    }
    let approval = 'FALSE';
    if (approvalSessionAllowed && actor.principalId) {
      const selfScope = approvalSelfScopeCondition(
        {
          principalId: actor.principalId,
          isRoot: scopesSatisfy(actor.scopes, 'root'),
          isAdministrator: !actor.suppressAdministratorArm && ADMINISTRATOR_DECIDED_ROLE(actor.role),
        },
        params,
        'fa',
      );
      approval = `fe.object_id IN (SELECT fa.id FROM approvals fa${selfScope ? ` WHERE ${selfScope}` : ''})`;
    }
    const live = (['task', 'phase', 'project', 'report', 'skill', 'personality'] as const).map((type) => {
      const scope = authorizationRepository.listScope(actor, type, 'read');
      const rendered = scope.render(params.length + 1);
      params.push(...rendered.params);
      return `(fe.object_type = '${type}' AND fe.object_id IN (SELECT ${scope.id} FROM ${scope.from} WHERE ${rendered.sql}))`;
    }).join('\n             OR ');
    const projectScope = authorizationRepository.listScope(actor, 'project', 'read');
    const projectRendered = projectScope.render(params.length + 1);
    params.push(...projectRendered.params);
    const transitionArms = [
      actor.authenticated ? 'fe.globally_visible = TRUE' : null,
      meParam ? `fe.owner_principal_id = ${meParam}::uuid` : null,
      meParam ? `fe.owner_principal_id IN (SELECT owner_group.id FROM principals owner_group
                   WHERE owner_group.kind = 'group'
                     AND ${groupOwnerCondition({ owner: 'owner_group.id', account: meParam, tier: 'use' })})` : null,
      `(fe.object_type IN (${[...PROJECT_INHERITING_TYPES].map((type) => `'${type}'`).join(', ')})
         AND fe.project_id IN (SELECT ${projectScope.id} FROM ${projectScope.from} WHERE ${projectRendered.sql}))`,
      meParam ? `(fe.object_type, fe.object_id) IN (SELECT g.resource_type, g.resource_id FROM grants g
                   WHERE ${READ_GRANT_OF(meParam)} AND g.resource_id IS NOT NULL)` : null,
      meParam ? `fe.object_type IN (SELECT g.resource_type FROM grants g
                   WHERE ${READ_GRANT_OF(meParam)} AND g.resource_id IS NULL)` : null,
    ].filter(Boolean).join('\n               OR ');
    const transition = `(right(fe.name, 8) = '.deleted' OR right(fe.name, 12) = '.acl_changed')`;
    return `(CASE WHEN fe.object_type = 'service' THEN ${serviceOwner}
                  WHEN fe.object_type = 'approval' THEN ${approval}
                  ELSE (${live}
             OR (${transition} AND (${transitionArms || 'FALSE'})))
             END)`;
  }

  private async readAfter(after: string, limit: number): Promise<FeedRow[]> {
    const result = await this.pool.query(
      `SELECT cursor, name, object_type, object_id, occurred_at,
              actor_principal_id, actor_handle, project_id, owner_principal_id,
              globally_visible, payload
         FROM feed_events
        WHERE cursor > $1::bigint
        ORDER BY cursor
        LIMIT $2`,
      [after, limit],
    );
    return result.rows;
  }

  private async admitRows(actor: AuthorizationActor, rows: FeedRow[]): Promise<FeedEvent[]> {
    return (await this.admittedRows(actor, rows)).map(toFeedEvent);
  }

  /** The feed's admission, row for row: the rule below, unchanged. */
  private async admittedRows(actor: AuthorizationActor, rows: FeedRow[]): Promise<FeedRow[]> {
    // F9-B3 privacy guard: 'service' carries 'shared' visibility in AuthorizationRepository,
    // so service events (e.g. service.units_sync_requested) MUST NEVER pass through the blanket
    // admin shortcut or authorizedIds('service'). Only the owning Connector's principal sees them.
    const actorPrincipal = actor.principalId ? String(actor.principalId).toLowerCase() : null;
    const isVisibleServiceRow = (row: any): boolean => (
      actorPrincipal !== null
      && row.owner_principal_id !== null
      && row.owner_principal_id !== undefined
      && String(row.owner_principal_id).toLowerCase() === actorPrincipal
    );
    // E1058: NO bearer credential and NO webhook ever receives approval events.
    // Check approval visibility BEFORE the blanket shortcut because a root-scoped
    // bearer satisfies blanket on tasks yet must NEVER see approval feed rows.
    const approvalSessionAllowed = Boolean(
      actor.principalId
      && isLoginSessionKind(actor.authMethod ?? undefined)
      && actor.authMethod !== 'cli_session',
    );
    const blanket = authorizationService.authorizeResource(
      actor, 'read', { type: 'task', id: '00000000-0000-4000-8000-000000000000' }, [],
    ).allowed;
    return blanket
      ? rows.filter((row: any) => (row.object_type !== 'service' || isVisibleServiceRow(row)) && (approvalSessionAllowed || row.object_type !== 'approval'))
      : this.scopeRows(actor, rows, approvalSessionAllowed);
  }

  /**
   * A transition event is the pair the contract makes DELIVERABLE past the
   * object's life: content-free deletion tombstones and ACL changes. Only
   * these may use the emission-time metadata bases below — an ordinary
   * lifecycle row is authorized by the object's CURRENT state alone, so a
   * former owner learns nothing after a transfer or revocation (round 1, F3).
   */
  private static isTransitionEvent(name: string): boolean {
    return name.endsWith('.deleted') || name.endsWith('.acl_changed');
  }

  private async scopeRows(actor: AuthorizationActor, rows: any[], approvalSessionAllowed = false): Promise<any[]> {
    if (rows.length === 0) return rows;
    const nonApprovalRows = rows.filter((row) => row.object_type !== 'approval');
    const approvalRows = approvalSessionAllowed ? rows.filter((row) => row.object_type === 'approval') : [];

    // Tier 1: live-object authorization, one batched query per object type —
    // the ONLY basis for ordinary lifecycle events.
    const actorPrincipal = actor.principalId ? String(actor.principalId).toLowerCase() : null;
    const byType = new Map<GrantResourceType, string[]>();
    for (const row of nonApprovalRows) {
      if (row.object_type === 'service') {
        // Handled strictly by owner_principal_id === actor.principalId below; never via authorizedIds.
        continue;
      }
      const ids = byType.get(row.object_type) ?? [];
      ids.push(String(row.object_id));
      byType.set(row.object_type, ids);
    }
    const liveAllowed = new Set<string>();
    await Promise.all([...byType.entries()].map(async ([type, ids]) => {
      const allowed = await authorizationRepository.authorizedIds(actor, type, ids, 'read');
      for (const id of allowed) liveAllowed.add(`${type}:${id}`);
    }));
    if (approvalRows.length > 0 && actor.principalId) {
      const approvalIds = [...new Set(approvalRows.map((row) => String(row.object_id)))];
      const isRoot = scopesSatisfy(actor.scopes, 'root');
      const isAdministrator = !actor.suppressAdministratorArm && ADMINISTRATOR_DECIDED_ROLE(actor.role);
      const approvalParams: unknown[] = [approvalIds];
      const selfScope = approvalSelfScopeCondition(
        { principalId: actor.principalId, isRoot, isAdministrator },
        approvalParams,
        'a',
      );
      const approvalRes = await this.pool.query(
        `SELECT a.id::text AS id FROM approvals a WHERE a.id = ANY($1::uuid[])${selfScope ? ` AND ${selfScope}` : ''}`,
        approvalParams,
      );
      for (const r of approvalRes.rows) liveAllowed.add(`approval:${r.id}`);
    }

    // Tier 2 (TRANSITION EVENTS ONLY): emission-time metadata — the recorded
    // entitlement principal (the object's owner, or for ACL transitions the
    // principal whose entitlement the change affected, e.g. a revoked
    // grantee — round 2, F3), a CURRENT grant on the object (exact or
    // typed-NULL wildcard), CURRENT authorization on the recorded parent
    // Project for PROJECT-INHERITING object types only (round 1 F4, bounded
    // by round 4 F1), or the recorded fact that the object was visible to
    // every authenticated reader (shared Skills).
    const residue = nonApprovalRows.filter(
      (row) => row.object_type !== 'service'
        && FeedEventService.isTransitionEvent(String(row.name))
        && !liveAllowed.has(`${row.object_type}:${row.object_id}`),
    );

    const grantAllowed = new Set<string>();
    const projectAllowed = new Set<string>();
    if (residue.length > 0 && actor.principalId) {
      const types = [...new Set(residue.map((row) => String(row.object_type)))];
      const ids = [...new Set(residue.map((row) => String(row.object_id)))];
      const grants = await this.pool.query(
        `SELECT resource_type, resource_id
           FROM grants
          WHERE ((grantee_type = 'principal' AND grantee_id = $1)
             OR (grantee_type = 'group' AND grantee_id IN (
                  SELECT gm.group_id FROM group_members gm
                    JOIN principals mp ON mp.id = gm.account_principal_id AND mp.status = 'active'
                   WHERE gm.account_principal_id = $1)))
            AND verb = 'read'
            AND (expires_at IS NULL OR expires_at > now())
            AND resource_type = ANY($2::text[])
            AND (resource_id IS NULL OR resource_id = ANY($3::uuid[]))`,
        [actor.principalId, types, ids],
      );
      for (const grant of grants.rows) {
        grantAllowed.add(
          grant.resource_id === null
            ? `${grant.resource_type}:*`
            : `${grant.resource_type}:${grant.resource_id}`,
        );
      }
    }
    // AZ-A12 clause 13 (card a9b1e69c): where the recorded owner is a GROUP,
    // the owner basis resolves through active membership, using the clause-6
    // USE-tier fragment (an active Group principal, an active member Account)
    // — never a second copy of it. Without this a Group owner reaches nobody.
    const groupOwnerAllowed = new Set<string>();
    const recordedOwners = [...new Set(residue.map((row) => row.owner_principal_id).filter(Boolean).map(String))]
      .filter((id) => UUID_TEXT.test(id) && id !== String(actor.principalId));
    if (recordedOwners.length > 0 && actor.principalId) {
      const members = await this.pool.query(
        `SELECT recorded.owner_id::text AS owner_id FROM unnest($1::uuid[]) AS recorded(owner_id)
          WHERE ${groupOwnerCondition({ owner: 'recorded.owner_id', account: '$2', tier: 'use' })}`,
        [recordedOwners, actor.principalId],
      );
      for (const row of members.rows) groupOwnerAllowed.add(String(row.owner_id));
    }

    const residueProjects = [...new Set(residue
      .filter((row) => PROJECT_INHERITING_TYPES.has(String(row.object_type)))
      .map((row) => row.project_id).filter(Boolean).map(String))];
    if (residueProjects.length > 0) {
      const allowedProjects = await authorizationRepository.authorizedIds(
        actor, 'project', residueProjects, 'read',
      );
      for (const id of allowedProjects) projectAllowed.add(id);
    }

    return rows.filter((row) => {
      if (row.object_type === 'service') {
        return actorPrincipal !== null
          && row.owner_principal_id !== null
          && row.owner_principal_id !== undefined
          && String(row.owner_principal_id).toLowerCase() === actorPrincipal;
      }
      const key = `${row.object_type}:${row.object_id}`;
      if (liveAllowed.has(key)) return true;
      if (row.object_type === 'approval') return false;
      if (!FeedEventService.isTransitionEvent(String(row.name))) return false;
      if (row.globally_visible === true && actor.authenticated) return true;
      if (actor.principalId && row.owner_principal_id
        && String(row.owner_principal_id) === String(actor.principalId)) return true;
      if (row.owner_principal_id && groupOwnerAllowed.has(String(row.owner_principal_id))) return true;
      if (PROJECT_INHERITING_TYPES.has(String(row.object_type))
        && row.project_id && projectAllowed.has(String(row.project_id))) return true;
      return grantAllowed.has(key) || grantAllowed.has(`${row.object_type}:*`);
    });
  }
}

type FeedRow = any;

/**
 * How a feed read reports its position.
 *   - `admitted` (the default; every caller-facing read: `GET /events`, the
 *     Connector notification socket's frames): `nextCursor` is the cursor of
 *     the last event RETURNED, or the caller's own cursor; the page is filled
 *     with admitted events (card bb88d00b).
 *   - `scanned`: one batch of `limit` ledger rows, admitted, with `nextCursor`
 *     the last row READ (hidden rows are passed over permanently). Only for a
 *     server-side bookmark no caller is answered with (the webhook delivery
 *     worker and the Connector wake loop).
 */
export interface FeedReadOptions { basis?: 'admitted' | 'scanned' }

export interface FeedPage {
  events: FeedEvent[];
  nextCursor: string;
  /** How far the read went. Names hidden rows: a server-side bookmark only.
   * Absent from a reader that does not report it: fall back to `nextCursor`. */
  scannedThrough?: string;
}

function toFeedEvent(row: FeedRow): FeedEvent {
  return {
    cursor: String(row.cursor),
    name: row.name,
    objectType: row.object_type,
    objectId: row.object_id,
    occurredAt: row.occurred_at,
    actorPrincipalId: row.actor_principal_id,
    actorHandle: row.actor_handle,
    projectId: row.project_id,
    ownerPrincipalId: row.owner_principal_id,
    payload: row.payload ?? {},
  };
}

export const feedEventService = new FeedEventService();

/** A current read grant held by `me` directly or through an active Group membership (the `grants` query below). */
function READ_GRANT_OF(me: string): string {
  return `((g.grantee_type = 'principal' AND g.grantee_id = ${me}::uuid)
             OR (g.grantee_type = 'group' AND g.grantee_id IN (
                  SELECT gm.group_id FROM group_members gm
                    JOIN principals mp ON mp.id = gm.account_principal_id AND mp.status = 'active'
                   WHERE gm.account_principal_id = ${me}::uuid)))
           AND g.verb = 'read'
           AND (g.expires_at IS NULL OR g.expires_at > now())`;
}

function ADMINISTRATOR_DECIDED_ROLE(role: string | null | undefined): boolean {
  return typeof role === 'string' && ADMINISTRATOR_ROLES.includes(role);
}
