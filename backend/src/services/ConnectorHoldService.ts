/**
 * ConnectorHoldService — the core hold switch per connector (the Budgets
 * design, ratified by owner ruling E492, sections 3.1 and 3.2; slice H1).
 *
 * The core NEVER computes a budget. A hold is a row (migration 171) opened by
 * a holder: an Account's hold Connector (`plugin`, enrolled in slice H2), the
 * connector's own Account in a login session (`account`) or an administrator
 * in a login session (`administrator`). At most one open hold per (connector,
 * holder); the connector is held while any open hold is IN FORCE (no expiry,
 * or an expiry still in the future on the DATABASE clock: every time in this
 * module is read from PostgreSQL's `now()`, never the application's clock).
 *
 * WHO IS HELD (C1): a request whose delegation chain carries a Connector link
 * (a `service` link with a parent) that has a hold in force, i.e. the
 * Connector and every Agent under it. A hold marked `agents_only` (C12) holds
 * only the Agents: the acting link must be an `agent`. Login sessions, an
 * Account's own bearer, API keys and legacy identities carry no Connector link
 * and are never held. What a held caller may still do is
 * `connectorHoldRefuses`, the one classifier.
 *
 * WHO LIFTS IT (3.2): its holder may clear only a hold it opened itself, and
 * only with reason `reset` or `budget-removed` (HOLD_RELEASE_REQUIRED
 * otherwise; a person never clears, a person releases). A person releases
 * through `release`: a login session with no delegation link plus a step-up
 * bound to (`connector.hold.release`, the hold id). The connector's own
 * Account releases holds a plugin or the Account itself opened on its
 * connectors; only an administrator releases a hold an administrator opened.
 * A release closes the hold and writes a RELEASE WINDOW; while it is open a set
 * by the same holder on the same connector is refused HOLD_RELEASED_UNTIL
 * unless the holder states a new crossing beyond the extra granted (the
 * holder's own claim: it guards against flapping, not against abuse).
 *
 * A hold only ever REFUSES: nothing here grants, widens or reads authority.
 */
import type { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import type { DelegationActorLink } from './AuthorizationService';
import { actingIsAgent, heldConnectorOf, holdsApplying } from '../utils/connectorHoldClassifier';
import { stepUpRequiredError, stepUpService } from './StepUpService';
import { auditService, type AuditActor } from './AuditService';
import { logCaughtFailure } from '../utils/secretSafeLog';

export type Queryable = Pick<Pool, 'query'> | PoolClient;

export const CONNECTOR_HOLD_RELEASE_STEP_UP_ACTION = 'connector.hold.release';
export const CONNECTOR_HOLD_AUDIT_RESOURCE_TYPE = 'connector_hold';
export const DEFAULT_RELEASE_HOURS = 24;
export const MAX_RELEASE_HOURS = 168;
/** The only reasons a holder clears its own hold with (section 3.2). */
export const HOLDER_CLEAR_REASONS: readonly string[] = ['reset', 'budget-removed'];
/** The most connectors one batch set or clear names (one Account's connectors, all or nothing). */
export const BATCH_LIMIT = 100;
export const CONNECTOR_HOLD_SCHEMA = 'rh.connector-hold/1';
/** The bound on the plugin bridge's held-Connector count (`accountHeldConnections`). */
export const ACCOUNT_HELD_STATEMENT_TIMEOUT = '2s';

export type HolderKind = 'plugin' | 'account' | 'administrator';
export type ClosedHow = 'reset' | 'budget-removed' | 'released' | 'expired';

export interface HoldRow {
  id: string;
  connectorId: string;
  connectorHandle: string | null;
  accountId: string;
  holderPrincipalId: string;
  holderKind: HolderKind;
  reasonCode: string;
  reasonText: string;
  agentsOnly: boolean;
  openedAt: string;
  expiresAt: string | null;
  closedAt: string | null;
  closedHow: ClosedHow | null;
  closedBy: string | null;
  /** Open and not past its expiry, on the database clock. */
  inForce: boolean;
  release: { releasedBy: string | null; releasedAt: string; extraShare: number | null; extraAmount: number | null; until: string } | null;
}

export class ConnectorHoldError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'ConnectorHoldError';
  }
}

export { actingIsAgent, heldConnectorOf, holdsApplying } from '../utils/connectorHoldClassifier';

export function releaseRouteOf(holdId: string): string {
  return `/connector-holds/${holdId}/release`;
}

/** The 423 message: the reasons (holder-written, short) and how a person releases it. */
export function holdMessage(holds: readonly Pick<HoldRow, 'reasonText'>[]): string {
  const reasons = holds.map((hold) => hold.reasonText).join('; ');
  return `Work is on hold for this connector: ${reasons}. Stop starting or advancing work and wait: `
    + 'only a person releases a hold, signed in to the board with step-up.';
}

/** The viewer of the hold reads, decided by the route from the authentication itself. */
export interface HoldViewer {
  principalId: string;
  /** An administrator LOGIN session: the estate. Never a bearer. */
  administrator: boolean;
  /** The Connector the caller's own chain carries (a Connector or one of its Agents). */
  chainConnectorId: string | null;
  /** The parentless Account the caller is (its login session or its own bearer). */
  accountId: string | null;
}

const ROW_COLUMNS = `h.id::text AS id, h.connector_id::text AS connector_id, c.handle AS connector_handle,
  h.account_id::text AS account_id, h.holder_principal_id::text AS holder_principal_id, h.holder_kind, h.reason_code,
  h.reason_text, h.agents_only, h.opened_at, h.expires_at, h.closed_at, h.closed_how, h.closed_by::text AS closed_by,
  (h.closed_at IS NULL AND (h.expires_at IS NULL OR h.expires_at > now())) AS in_force,
  w.released_by::text AS w_released_by, w.released_at AS w_released_at, w.extra_share AS w_extra_share,
  w.extra_amount AS w_extra_amount, w.until_at AS w_until`;
const ROW_FROM = `FROM connector_holds h
  LEFT JOIN principals c ON c.id = h.connector_id
  LEFT JOIN connector_hold_release_windows w ON w.hold_id = h.id`;

/** The hold Connector is exempt from holds (design 3.2): the gate never finds a hold on it in force. */
const HOLD_CONNECTOR_EXEMPT = 'NOT EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = h.connector_id)';

const iso = (value: unknown): string | null => (value === null || value === undefined ? null : new Date(value as string).toISOString());

function rowOf(r: any): HoldRow {
  return {
    id: r.id, connectorId: r.connector_id, connectorHandle: r.connector_handle ?? null, accountId: r.account_id,
    holderPrincipalId: r.holder_principal_id, holderKind: r.holder_kind, reasonCode: r.reason_code, reasonText: r.reason_text,
    agentsOnly: r.agents_only === true, openedAt: iso(r.opened_at)!, expiresAt: iso(r.expires_at), closedAt: iso(r.closed_at),
    closedHow: r.closed_how ?? null, closedBy: r.closed_by ?? null, inForce: r.in_force === true,
    release: r.w_released_at ? {
      releasedBy: r.w_released_by ?? null, releasedAt: iso(r.w_released_at)!, extraShare: r.w_extra_share === null ? null : Number(r.w_extra_share),
      extraAmount: r.w_extra_amount === null ? null : Number(r.w_extra_amount), until: iso(r.w_until)!,
    } : null,
  };
}

/**
 * What every read answers for one hold. Holder identities are shown as kinds
 * to everyone; the principal ids behind them (the holder, who closed it, who
 * released it) only to the connector's Account and administrators. A
 * Connector or Agent bearer reading its own holds (`chainConnectorId`) gets
 * the kinds and times without those ids.
 */
export function holdView(row: HoldRow, viewer: Pick<HoldViewer, 'chainConnectorId'> | null = null): Record<string, unknown> {
  const identities = !(viewer && viewer.chainConnectorId !== null);
  return {
    id: row.id, connectorId: row.connectorId, connectorHandle: row.connectorHandle, accountId: row.accountId,
    holderKind: row.holderKind, holderPrincipalId: identities ? row.holderPrincipalId : null, reasonCode: row.reasonCode, reasonText: row.reasonText,
    agentsOnly: row.agentsOnly, openedAt: row.openedAt, expiresAt: row.expiresAt, inForce: row.inForce,
    closedAt: row.closedAt, closedHow: row.closedHow, closedBy: identities ? row.closedBy : null,
    release: row.release && !identities ? { ...row.release, releasedBy: null } : row.release,
    releaseVia: row.inForce ? releaseRouteOf(row.id) : null,
  };
}

function visibilitySql(viewer: HoldViewer, params: unknown[]): string {
  if (viewer.administrator) return 'TRUE';
  if (viewer.chainConnectorId) { params.push(viewer.chainConnectorId); return `h.connector_id = $${params.length}::uuid`; }
  if (viewer.accountId) { params.push(viewer.accountId); return `h.account_id = $${params.length}::uuid`; }
  return 'FALSE';
}

const REASON_CODE = /^[a-z][a-z0-9-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function connectorIdsOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > BATCH_LIMIT) {
    throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_INVALID', `connectorIds must be a list of 1 to ${BATCH_LIMIT} connector ids`);
  }
  const ids = value.map((entry) => (typeof entry === 'string' ? entry.toLowerCase() : ''));
  if (ids.some((id) => !UUID.test(id))) throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_INVALID', 'connectorIds must be full UUIDs');
  if (new Set(ids).size !== ids.length) throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_INVALID', 'connectorIds must not repeat');
  return ids;
}

export interface Holder { principalId: string; kind: HolderKind }

export class ConnectorHoldService {
  constructor(private readonly db: Pool = defaultPool) {}

  /**
   * THE GATE'S READ: the holds in force on one connector, oldest first (one
   * statement, the database clock). An Account's hold Connector (slice H2,
   * migration 173) is EXEMPT from holds (design 3.2): no hold on it is ever in
   * force, whatever a row says.
   */
  async holdsInForceForConnector(connectorId: string, q: Queryable = this.db): Promise<HoldRow[]> {
    const rows = await q.query(
      `SELECT ${ROW_COLUMNS} ${ROW_FROM}
        WHERE h.connector_id = $1::uuid AND h.closed_at IS NULL AND (h.expires_at IS NULL OR h.expires_at > now())
          AND ${HOLD_CONNECTOR_EXEMPT}
        ORDER BY h.opened_at, h.id`, [connectorId]);
    return rows.rows.map(rowOf);
  }

  /** GET /connector-holds/self: whether the caller's OWN chain is held, and why. */
  async selfRead(links: readonly DelegationActorLink[] | null | undefined): Promise<Record<string, unknown>> {
    const connectorId = heldConnectorOf(links);
    if (!connectorId) {
      return { schemaVersion: CONNECTOR_HOLD_SCHEMA, held: false, connectorId: null, holds: [], message: null };
    }
    const applying = holdsApplying(await this.holdsInForceForConnector(connectorId), actingIsAgent(links));
    return {
      schemaVersion: CONNECTOR_HOLD_SCHEMA,
      held: applying.length > 0,
      connectorId,
      holds: applying.map((row) => ({
        id: row.id, reasonCode: row.reasonCode, reasonText: row.reasonText, holderKind: row.holderKind,
        agentsOnly: row.agentsOnly, openedAt: row.openedAt, expiresAt: row.expiresAt, releaseVia: releaseRouteOf(row.id),
      })),
      message: applying.length > 0 ? holdMessage(applying) : null,
    };
  }

  /** GET /connector-holds: the holds this viewer may read (open by default), newest first, at most 500. */
  async list(viewer: HoldViewer, query: { state: 'open' | 'all'; connectorId: string | null }): Promise<HoldRow[]> {
    const params: unknown[] = [];
    const clauses = [visibilitySql(viewer, params)];
    if (query.state === 'open') clauses.push('h.closed_at IS NULL');
    if (query.connectorId) { params.push(query.connectorId); clauses.push(`h.connector_id = $${params.length}::uuid`); }
    const rows = await this.db.query(
      `SELECT ${ROW_COLUMNS} ${ROW_FROM} WHERE ${clauses.join(' AND ')} ORDER BY h.opened_at DESC, h.id DESC LIMIT 500`, params);
    return rows.rows.map(rowOf);
  }

  /** One hold, or null when this viewer may not read it (the route answers the same 404 as an unknown id). */
  async get(viewer: HoldViewer, id: string, q: Queryable = this.db): Promise<HoldRow | null> {
    const params: unknown[] = [id];
    const visible = visibilitySql(viewer, params);
    const rows = await q.query(`SELECT ${ROW_COLUMNS} ${ROW_FROM} WHERE h.id = $1::uuid AND ${visible}`, params);
    return rows.rows[0] ? rowOf(rows.rows[0]) : null;
  }

  /** The Action Center's read: holds in force an administrator (every one) or an Account (its connectors') sees. */
  async hubReadings(viewer: { principalId: string; administrator: boolean }): Promise<HoldRow[]> {
    const params: unknown[] = [];
    const visible = viewer.administrator ? 'TRUE' : (params.push(viewer.principalId), `h.account_id = $${params.length}::uuid`);
    const rows = await this.db.query(
      `SELECT ${ROW_COLUMNS} ${ROW_FROM}
        WHERE ${visible} AND h.closed_at IS NULL AND (h.expires_at IS NULL OR h.expires_at > now())
        ORDER BY h.opened_at DESC, h.id DESC LIMIT 500`, params);
    return rows.rows.map(rowOf);
  }

  /**
   * The plugin bridge's `holds` member (card 6f981219, design C3, Verifier condition K-B): HOW MANY of one
   * Account's OWN Connectors have a hold in force, and nothing else. The Account is the only input: there is
   * no viewer and no administrator branch, so an administrator's login session counts its own Connectors
   * exactly as anyone else's does (the estate-wide list read above is deliberately not reused). A Connector
   * is the Account's own when it is a `service` principal whose parent IS the Account; a row naming any other
   * principal (another Account's Connector, the Account itself) is never counted. The hold Connector is exempt,
   * as at the gate. One READ ONLY statement under a short timeout, so a slow read fails rather than stalls.
   */
  async accountHeldConnections(accountId: string): Promise<number> {
    const client = await this.db.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout = '${ACCOUNT_HELD_STATEMENT_TIMEOUT}'`);
      const result = await client.query(
        `SELECT COUNT(DISTINCT h.connector_id)::int AS held
           FROM connector_holds h
           JOIN principals c ON c.id = h.connector_id
          WHERE c.kind = 'service' AND c.parent_principal_id = $1::uuid
            AND h.closed_at IS NULL AND (h.expires_at IS NULL OR h.expires_at > now())
            AND ${HOLD_CONNECTOR_EXEMPT}`, [accountId]);
      await client.query('COMMIT');
      return Number(result.rows[0]?.held ?? 0);
    } catch (err) {
      await client.query('ROLLBACK').catch((rollbackErr: Error) => { broken = rollbackErr; });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  private async event(client: PoolClient, row: { id: string; connectorId: string; accountId: string; reasonCode: string },
    event: 'set' | 'cleared' | 'released' | 'expired', actorPrincipalId: string | null): Promise<void> {
    await client.query(
      `INSERT INTO connector_hold_events (hold_id, connector_id, account_id, event, reason_code, actor_principal_id)
       VALUES ($1, $2, $3, $4, $5, $6)`, [row.id, row.connectorId, row.accountId, event, row.reasonCode, actorPrincipalId]);
  }

  /**
   * The connectors of ONE Account, locked, that this holder may hold. A
   * connector the holder may not address answers the same 404 as an unknown
   * id. An administrator holds any Account's connectors; an Account (or its
   * plugin holder) only its own. Two Accounts in one batch are refused.
   */
  private async connectorsOf(client: PoolClient, holder: Holder, holderAccountId: string | null, ids: string[]): Promise<string> {
    const found = await client.query(
      `SELECT c.id::text AS id, a.id::text AS account_id,
              EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = c.id) AS hold_connector
         FROM principals c JOIN principals a ON a.id = c.parent_principal_id
        WHERE c.id = ANY($1::uuid[]) AND c.kind = 'service' AND a.parent_principal_id IS NULL AND a.kind = 'human'
        ORDER BY c.id FOR UPDATE OF c`, [ids]);
    const accounts = new Set<string>(found.rows.map((r: any) => String(r.account_id)));
    const reachable = found.rows.filter((r: any) => holder.kind === 'administrator' || String(r.account_id) === holderAccountId);
    if (reachable.length !== ids.length) {
      throw new ConnectorHoldError(404, 'CONNECTOR_HOLD_CONNECTOR_NOT_FOUND', 'One or more connectors are not found');
    }
    if (accounts.size !== 1) {
      throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_ONE_ACCOUNT', 'A batch names the connectors of one Account only');
    }
    if (ids.includes(holder.principalId)) {
      throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_INVALID', 'A holder never holds itself');
    }
    if (reachable.some((r: any) => r.hold_connector === true)) {
      // Slice H2 (design 3.2): an Account's hold Connector is exempt from holds.
      throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_EXEMPT', "An Account's hold Connector is exempt from holds");
    }
    return [...accounts][0];
  }

  /**
   * POST /connector-holds/batch-set (section 3.2, N2): open a hold on every
   * named connector of one Account, ALL OR NOTHING. A connector this holder
   * already holds keeps its open hold (`kept`); a hold of this holder found
   * past its expiry is closed `expired` first. Refused HOLD_RELEASED_UNTIL
   * while a release window of this holder on a connector is open, unless
   * `newCrossing` is true.
   */
  async setBatch(input: {
    holder: Holder; holderAccountId: string | null; actor: AuditActor; body: Record<string, unknown>;
  }): Promise<{ opened: string[]; kept: string[] }> {
    const body = input.body;
    const extra = Object.keys(body).find((key) => !['connectorIds', 'reasonCode', 'reasonText', 'expiresAt', 'agentsOnly', 'newCrossing'].includes(key));
    if (extra) throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_INVALID', `Unknown field: ${extra}`);
    const ids = connectorIdsOf(body.connectorIds);
    if (typeof body.reasonCode !== 'string' || !REASON_CODE.test(body.reasonCode)) {
      throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_INVALID', 'reasonCode must be a short lower-case code (a-z, 0-9, -; at most 64)');
    }
    if (typeof body.reasonText !== 'string' || body.reasonText.trim().length === 0 || body.reasonText.length > 300) {
      throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_INVALID', 'reasonText must be 1 to 300 characters');
    }
    if (body.agentsOnly !== undefined && typeof body.agentsOnly !== 'boolean') {
      throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_INVALID', 'agentsOnly must be a boolean');
    }
    if (body.newCrossing !== undefined && typeof body.newCrossing !== 'boolean') {
      throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_INVALID', 'newCrossing must be a boolean');
    }
    let expiresAt: string | null = null;
    if (body.expiresAt !== undefined && body.expiresAt !== null) {
      if (typeof body.expiresAt !== 'string' || Number.isNaN(Date.parse(body.expiresAt))) {
        throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_INVALID', 'expiresAt must be an ISO-8601 time');
      }
      expiresAt = new Date(body.expiresAt).toISOString();
    }
    const reasonText = body.reasonText.trim();
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      if (expiresAt !== null) {
        const future = await client.query('SELECT $1::timestamptz > now() AS ok', [expiresAt]);
        if (!future.rows[0].ok) throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_INVALID', 'expiresAt must be in the future');
      }
      const accountId = await this.connectorsOf(client, input.holder, input.holderAccountId, ids);
      if (body.newCrossing !== true) {
        const windows = await client.query(
          `SELECT connector_id::text AS connector_id, max(until_at) AS until_at FROM connector_hold_release_windows
            WHERE connector_id = ANY($1::uuid[]) AND holder_principal_id = $2 AND until_at > now()
            GROUP BY connector_id ORDER BY connector_id`, [ids, input.holder.principalId]);
        if (windows.rows.length > 0) {
          throw new ConnectorHoldError(409, 'HOLD_RELEASED_UNTIL',
            `A person released this holder's hold on ${windows.rows.length === 1 ? 'a connector' : `${windows.rows.length} connectors`} until ${iso(windows.rows[0].until_at)}; set again only for a new crossing beyond the extra granted (newCrossing: true)`);
        }
      }
      const opened: string[] = [];
      const kept: string[] = [];
      for (const connectorId of ids) {
        const existing = (await client.query(
          `SELECT id::text AS id, (expires_at IS NOT NULL AND expires_at <= now()) AS expired, reason_code
             FROM connector_holds WHERE connector_id = $1 AND holder_principal_id = $2 AND closed_at IS NULL FOR UPDATE`,
          [connectorId, input.holder.principalId])).rows[0];
        if (existing && !existing.expired) { kept.push(String(existing.id)); continue; }
        if (existing) {
          await client.query(`UPDATE connector_holds SET closed_at = now(), closed_how = 'expired' WHERE id = $1`, [existing.id]);
          await this.event(client, { id: String(existing.id), connectorId, accountId, reasonCode: String(existing.reason_code) }, 'expired', null);
        }
        const inserted = await client.query(
          `INSERT INTO connector_holds (connector_id, account_id, holder_principal_id, holder_kind, reason_code, reason_text, agents_only, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id::text AS id`,
          [connectorId, accountId, input.holder.principalId, input.holder.kind, body.reasonCode, reasonText, body.agentsOnly === true, expiresAt]);
        const id = String(inserted.rows[0].id);
        opened.push(id);
        await this.event(client, { id, connectorId, accountId, reasonCode: body.reasonCode }, 'set', input.holder.principalId);
      }
      await auditService.record({
        action: 'connector.hold.set', actor: input.actor, resourceType: CONNECTOR_HOLD_AUDIT_RESOURCE_TYPE,
        resourceId: opened[0] ?? kept[0] ?? null,
        metadata: { holderKind: input.holder.kind, connectorIds: ids, reasonCode: body.reasonCode, agentsOnly: body.agentsOnly === true,
          expiresAt, newCrossing: body.newCrossing === true, opened, kept },
      }, client);
      await client.query('COMMIT');
      return { opened, kept };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * POST /connector-holds/batch-clear (section 3.2): the holder closes ITS OWN
   * open holds on the named connectors with reason `reset` or
   * `budget-removed`, all or nothing. A connector it holds nothing on is
   * refused (nothing is cleared). A person never clears: a person releases
   * (HOLD_RELEASE_REQUIRED), which the route decides before this runs.
   */
  async clearBatch(input: { holder: Holder; actor: AuditActor; body: Record<string, unknown> }): Promise<{ cleared: string[] }> {
    const body = input.body;
    const extra = Object.keys(body).find((key) => !['connectorIds', 'reason'].includes(key));
    if (extra) throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_INVALID', `Unknown field: ${extra}`);
    const ids = connectorIdsOf(body.connectorIds);
    if (typeof body.reason !== 'string' || !HOLDER_CLEAR_REASONS.includes(body.reason)) {
      throw new ConnectorHoldError(403, 'HOLD_RELEASE_REQUIRED',
        'A holder clears its own hold only with reason reset or budget-removed; every other lift is a release by a person');
    }
    if (input.holder.kind !== 'plugin') {
      throw new ConnectorHoldError(403, 'HOLD_RELEASE_REQUIRED', 'A person lifts a hold by releasing it (signed in, with step-up), never by a clear');
    }
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const open = await client.query(
        `SELECT id::text AS id, connector_id::text AS connector_id, account_id::text AS account_id, reason_code
           FROM connector_holds WHERE connector_id = ANY($1::uuid[]) AND holder_principal_id = $2 AND closed_at IS NULL
          ORDER BY connector_id FOR UPDATE`, [ids, input.holder.principalId]);
      if (open.rows.length !== ids.length) {
        throw new ConnectorHoldError(404, 'CONNECTOR_HOLD_NOT_FOUND', 'This holder holds nothing open on one or more of these connectors');
      }
      const cleared: string[] = [];
      for (const r of open.rows) {
        await client.query(`UPDATE connector_holds SET closed_at = now(), closed_by = $2, closed_how = $3 WHERE id = $1`,
          [r.id, input.holder.principalId, body.reason]);
        await this.event(client, { id: String(r.id), connectorId: String(r.connector_id), accountId: String(r.account_id), reasonCode: String(r.reason_code) },
          'cleared', input.holder.principalId);
        cleared.push(String(r.id));
      }
      await auditService.record({
        action: 'connector.hold.clear', actor: input.actor, resourceType: CONNECTOR_HOLD_AUDIT_RESOURCE_TYPE, resourceId: cleared[0],
        metadata: { holderKind: input.holder.kind, connectorIds: ids, reason: body.reason, cleared },
      }, client);
      await client.query('COMMIT');
      return { cleared };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Leaving Budgets (slice H2, design 3.2): close every open hold this holder
   * opened, `budget-removed`, inside the caller's transaction (the enrolment
   * leave), with one `cleared` event each. Returns the closed hold ids.
   */
  async closeHolderHolds(client: PoolClient, holderPrincipalId: string): Promise<string[]> {
    const open = await client.query(
      `SELECT id::text AS id, connector_id::text AS connector_id, account_id::text AS account_id, reason_code
         FROM connector_holds WHERE holder_principal_id = $1 AND closed_at IS NULL ORDER BY connector_id FOR UPDATE`,
      [holderPrincipalId]);
    const closed: string[] = [];
    for (const r of open.rows) {
      await client.query(`UPDATE connector_holds SET closed_at = now(), closed_by = $2, closed_how = 'budget-removed' WHERE id = $1`,
        [r.id, holderPrincipalId]);
      await this.event(client, { id: String(r.id), connectorId: String(r.connector_id), accountId: String(r.account_id), reasonCode: String(r.reason_code) },
        'cleared', holderPrincipalId);
      closed.push(String(r.id));
    }
    return closed;
  }

  /**
   * POST /connector-holds/:id/release (section 3.2). The route has already
   * established a login session with no delegation link. One transaction: the
   * row locked and read through the viewer (404 otherwise), in force (409),
   * the standing (an administrator; or the connector's own Account for a hold
   * a plugin or the Account opened), the step-up bound to
   * (`connector.hold.release`, the hold id) burned, then the hold closed and
   * the release window written.
   */
  async release(input: {
    holdId: string; viewer: HoldViewer; actor: AuditActor; body: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    const body = input.body;
    const extra = Object.keys(body).find((key) => !['extraShare', 'extraAmount', 'durationHours', 'stepUpToken'].includes(key));
    if (extra) throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_RELEASE_INVALID', `Unknown field: ${extra}`);
    const positive = (value: unknown, max: number | null): boolean =>
      typeof value === 'number' && Number.isFinite(value) && value > 0 && (max === null || value <= max);
    if (body.extraShare !== undefined && !positive(body.extraShare, 100)) {
      throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_RELEASE_INVALID', 'extraShare must be a number above 0 and at most 100');
    }
    if (body.extraAmount !== undefined && !positive(body.extraAmount, null)) {
      throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_RELEASE_INVALID', 'extraAmount must be a number above 0');
    }
    if (body.durationHours !== undefined && !positive(body.durationHours, MAX_RELEASE_HOURS)) {
      throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_RELEASE_INVALID', `durationHours must be a number above 0 and at most ${MAX_RELEASE_HOURS}`);
    }
    const hours = (body.durationHours as number | undefined) ?? DEFAULT_RELEASE_HOURS;
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM connector_holds WHERE id = $1::uuid FOR UPDATE', [input.holdId]);
      const row = await this.get(input.viewer, input.holdId, client);
      if (!row) throw new ConnectorHoldError(404, 'CONNECTOR_HOLD_NOT_FOUND', 'No connector hold with that id');
      if (!row.inForce) throw new ConnectorHoldError(409, 'CONNECTOR_HOLD_NOT_IN_FORCE', 'This hold is not in force; there is nothing to release');
      const ownAccount = input.viewer.accountId !== null && row.accountId === input.viewer.accountId;
      if (!input.viewer.administrator && !(ownAccount && row.holderKind !== 'administrator')) {
        throw new ConnectorHoldError(403, 'HOLD_RELEASE_REQUIRES_ADMINISTRATOR', 'Only an administrator releases a hold an administrator opened');
      }
      if (typeof body.stepUpToken !== 'string' || body.stepUpToken.length === 0) {
        throw await stepUpRequiredError(input.viewer.principalId, CONNECTOR_HOLD_RELEASE_STEP_UP_ACTION, input.holdId,
          'Releasing a connector hold needs a single-use step-up bound to (connector.hold.release, the hold id)', client);
      }
      const stepUp = await stepUpService.consume(client, {
        token: body.stepUpToken, principalId: input.viewer.principalId, action: CONNECTOR_HOLD_RELEASE_STEP_UP_ACTION, targetId: input.holdId,
      });
      await client.query(`UPDATE connector_holds SET closed_at = now(), closed_by = $2, closed_how = 'released' WHERE id = $1`,
        [row.id, input.viewer.principalId]);
      await client.query(
        `INSERT INTO connector_hold_release_windows (hold_id, connector_id, holder_principal_id, released_by, extra_share, extra_amount, until_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7::double precision * 3600))`,
        [row.id, row.connectorId, row.holderPrincipalId, input.viewer.principalId, body.extraShare ?? null, body.extraAmount ?? null, hours]);
      await this.event(client, row, 'released', input.viewer.principalId);
      await auditService.record({
        action: 'connector.hold.release', actor: input.actor, resourceType: CONNECTOR_HOLD_AUDIT_RESOURCE_TYPE, resourceId: row.id,
        metadata: { connectorId: row.connectorId, holderKind: row.holderKind, reasonCode: row.reasonCode,
          extraShare: body.extraShare ?? null, extraAmount: body.extraAmount ?? null, durationHours: hours,
          stepUpTokenId: stepUp.tokenId, stepUpMethod: stepUp.method },
      }, client);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    const after = await this.get({ ...input.viewer, administrator: true }, input.holdId);
    return { success: true, hold: after ? holdView(after) : null };
  }
}

export const connectorHoldService = new ConnectorHoldService();

/** The plugin bridge's `holds` member (card 6f981219, design C3, Verifier condition K-B). */
export const PLUGIN_HOLDS_SCHEMA = 'rh.plugin.holds/1';

/**
 * `holds`: whether any of the caller Account's OWN Connectors has a usage hold in force, and how many.
 * A count only: no Connector id, name or hold detail ever reaches a plugin. The Account's own Connectors
 * even for an administrator session (`accountHeldConnections` takes the Account and nothing else). A caller
 * without Account-wide task reach (the boardMetrics rule on this route: `tasks:read` and full reach) and a read
 * that fails are answered `held: null`, never `false`: what is not known is not reported as "not held".
 */
export async function pluginHolds(accountId: string, reach: boolean): Promise<Record<string, unknown>> {
  const unknown = (reason: 'caller-reach' | 'unavailable') =>
    ({schemaVersion:PLUGIN_HOLDS_SCHEMA,held:null,connections:null,observedAt:null,reason});
  if (!reach) return unknown('caller-reach');
  try {
    const connections = await connectorHoldService.accountHeldConnections(accountId);
    return {schemaVersion:PLUGIN_HOLDS_SCHEMA,held:connections > 0,connections,observedAt:new Date().toISOString()};
  } catch (err) {
    logCaughtFailure('[Plugin host] bridge holds read failed',err);
    return unknown('unavailable');
  }
}
