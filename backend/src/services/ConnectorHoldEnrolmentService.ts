/**
 * ConnectorHoldEnrolmentService — the per-Account hold Connector and the reads
 * it decides holds from (the Budgets design, ratified by owner ruling E492,
 * sections 3.2 and 3.3, C4; slice H2; migration 173).
 *
 * ENROLMENT. An Account enrols in Budgets from its own login session with a
 * step-up bound to (`connector.hold.enrol`, the Account). That one act creates
 * a Connector of that Account (an ordinary `connector` registry row, its
 * service principal, `services.kind` unchanged), records it in
 * `connector_hold_enrolments`, and issues its one credential carrying exactly
 * `holds:write`, pinned to REST (`api`): the secret is returned once, for the
 * plugin's own secret store. Leaving (`connector.hold.leave`, the enrolment)
 * revokes every credential of that Connector and closes the holder's open
 * holds `budget-removed`. At most one live enrolment per Account.
 *
 * THE HOLDER. A request acts as an Account's hold Connector only when ALL of
 * these hold, read from the authentication and the stored rows, never from a
 * parameter: a bearer (never a login session); a two-link chain whose acting
 * link is a `service` principal directly under a parentless human Account; the
 * credential it presented carries exactly `holds:write` and is not revoked;
 * its effective scopes (the chain walk) still include `holds:write`; and a
 * LIVE enrolment names exactly that (Account, Connector) pair. The chain walk
 * narrows every read and every hold to that Account: there is no cross-Account
 * authority (design 3.2).
 *
 * THE READS (design 3.3). The Account's connectors (the hold Connector itself
 * left out), the quota observations, the per-connector hourly usage rollups
 * and the release windows; each narrowed to ONE Account, by the holder's
 * enrolment or by the Account's own login session. A foreign or unknown
 * connector id in a filter selects nothing: the answer has the same shape as
 * for a connector with no readings.
 */
import crypto from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import type { DelegationActorLink } from './AuthorizationService';
import { auditService, type AuditActor } from './AuditService';
import { stepUpRequiredError, stepUpService } from './StepUpService';
import { principalService, HOLDS_WRITE_SCOPE } from './PrincipalService';
import { serviceRegistry } from './ServiceRegistry';
import { connectorHoldService, ConnectorHoldError } from './ConnectorHoldService';
import { activeConnectorAccountSql } from './ConnectorAccountScope';
import { telemetryProjectionService } from './TelemetryProjectionService';
import { usageQuotaObservationRetentionDays } from '../utils/usageQuotaRetention';
import { isLoginSessionKind } from '../utils/administratorSession';

export const HOLD_ENROL_STEP_UP_ACTION = 'connector.hold.enrol';
export const HOLD_LEAVE_STEP_UP_ACTION = 'connector.hold.leave';
export const HOLD_ENROLMENT_SCHEMA = 'rh.connector-hold-enrolment/1';
export const HOLD_READINGS_SCHEMA = 'rh.connector-hold-readings/1';
export const HOLD_ENROLMENT_AUDIT_RESOURCE_TYPE = 'connector_hold_enrolment';
/** The most rows one observation or rollup read returns; `truncated` says when there were more. */
export const READ_ROW_LIMIT = 10_000;
/** The default range of a read: the last 24 hours. */
export const DEFAULT_RANGE_HOURS = 24;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WINDOW_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const iso = (value: unknown): string | null => (value === null || value === undefined ? null : new Date(value as string).toISOString());

/** The hold Connector a request acts as, or null: decided from the authentication and stored rows only. */
export interface HoldHolder { connectorId: string; accountId: string; credentialId: string }

/** What a read is narrowed to: ONE Account, and (for the holder) the holder itself. */
export interface ReadingViewer { accountId: string; holderConnectorId: string | null }

export interface ReadRange { from: string; to: string; connectorId: string | null }

/** Parse the shared read filters (from, to, connectorId); throws a 400 ConnectorHoldError. */
export function readRangeOf(query: Record<string, unknown>, extraKeys: readonly string[] = []): ReadRange & Record<string, unknown> {
  const known = ['from', 'to', 'connectorId', ...extraKeys];
  const unknown = Object.keys(query).find((key) => !known.includes(key));
  if (unknown) throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_READ_INVALID', `Unknown query parameter: ${unknown}`);
  const time = (name: string, raw: unknown): number | null => {
    if (raw === undefined) return null;
    if (typeof raw !== 'string' || Number.isNaN(Date.parse(raw))) {
      throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_READ_INVALID', `${name} must be an ISO-8601 time`);
    }
    return Date.parse(raw);
  };
  const to = time('to', query.to) ?? Date.now();
  const from = time('from', query.from) ?? to - DEFAULT_RANGE_HOURS * 3_600_000;
  const maxDays = usageQuotaObservationRetentionDays();
  if (from >= to) throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_READ_INVALID', 'from must be before to');
  if (to - from > maxDays * 86_400_000) {
    throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_READ_INVALID', `A read covers at most ${maxDays} days (the observation retention)`);
  }
  const connectorId = query.connectorId;
  if (connectorId !== undefined && (typeof connectorId !== 'string' || !UUID.test(connectorId))) {
    throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_READ_INVALID', 'connectorId must be a full lower-case UUID');
  }
  return { ...query, from: new Date(from).toISOString(), to: new Date(to).toISOString(), connectorId: (connectorId as string | undefined) ?? null };
}

export class ConnectorHoldEnrolmentService {
  constructor(private readonly db: Pool = defaultPool) {}

  /**
   * THE HOLDER CHECK. Null unless every condition in the module comment holds.
   * `effectiveScopes` is the request's chain-walked scope set (req.scopes).
   */
  async holderOf(input: {
    authMethod: string | undefined; credentialId: string | undefined; links: readonly DelegationActorLink[] | null | undefined;
    effectiveScopes: readonly string[] | null | undefined;
  }): Promise<HoldHolder | null> {
    if (isLoginSessionKind(input.authMethod) || !input.credentialId) return null;
    const links = input.links;
    if (!links || links.length !== 2) return null;
    const [acting, account] = links;
    if (acting.kind !== 'service' || acting.legacyIdentity || acting.boundTaskId || acting.parentPrincipalId !== account.principalId) return null;
    if (account.kind !== 'human' || account.parentPrincipalId !== null || account.legacyIdentity) return null;
    if (!Array.isArray(input.effectiveScopes) || !input.effectiveScopes.includes(HOLDS_WRITE_SCOPE)) return null;
    const row = await this.db.query(
      `SELECT c.scopes FROM principal_credentials c
         JOIN connector_hold_enrolments e ON e.connector_id = c.principal_id
        WHERE c.id = $1::uuid AND c.principal_id = $2::uuid AND c.revoked_at IS NULL
          AND (c.expires_at IS NULL OR c.expires_at > now())
          AND e.account_id = $3::uuid AND e.left_at IS NULL`,
      [input.credentialId, acting.principalId, account.principalId]);
    const scopes = row.rows[0]?.scopes;
    if (!Array.isArray(scopes) || scopes.length !== 1 || scopes[0] !== HOLDS_WRITE_SCOPE) return null;
    return { connectorId: String(acting.principalId), accountId: String(account.principalId), credentialId: input.credentialId };
  }

  /** GET /connector-holds/enrolment: the Account's live enrolment, if any (never a secret). */
  async status(accountId: string): Promise<Record<string, unknown>> {
    const live = await this.db.query(
      `SELECT e.id::text AS id, e.connector_id::text AS connector_id, p.handle, e.enrolled_at,
              (SELECT count(*) FROM principal_credentials c WHERE c.principal_id = e.connector_id AND c.revoked_at IS NULL)::int AS live_credentials
         FROM connector_hold_enrolments e LEFT JOIN principals p ON p.id = e.connector_id
        WHERE e.account_id = $1::uuid AND e.left_at IS NULL`, [accountId]);
    const r = live.rows[0];
    return {
      schemaVersion: HOLD_ENROLMENT_SCHEMA,
      enrolled: Boolean(r),
      enrolment: r ? { id: r.id, connectorId: r.connector_id, connectorHandle: r.handle ?? null, enrolledAt: iso(r.enrolled_at),
        liveCredentials: Number(r.live_credentials), scopes: [HOLDS_WRITE_SCOPE] } : null,
    };
  }

  /**
   * POST /connector-holds/enrolment. The route has established the Account's
   * own login session (no delegation link) and a role that may write. One
   * transaction: the Account locked, no live enrolment (409), the step-up
   * burned, the Connector registered, the enrolment row written, then the
   * credential issued through the one credential policy (which sees the row
   * and admits exactly holds:write), the audit row, COMMIT.
   */
  async enrol(input: { accountId: string; actor: AuditActor; body: Record<string, unknown> }): Promise<Record<string, unknown>> {
    const extra = Object.keys(input.body).find((key) => key !== 'stepUpToken');
    if (extra) throw new ConnectorHoldError(400, 'HOLD_ENROLMENT_INVALID', `Unknown field: ${extra}`);
    const client = await this.db.connect();
    let issued: { fullKey: string; credentialId: string; keyId: string };
    let enrolmentId: string;
    let connectorId: string;
    try {
      await client.query('BEGIN');
      await this.assertNoLiveEnrolment(client, input.accountId);
      const token = input.body.stepUpToken;
      if (typeof token !== 'string' || token.length === 0) {
        throw await stepUpRequiredError(input.accountId, HOLD_ENROL_STEP_UP_ACTION, input.accountId,
          'Enrolling in Budgets needs a single-use step-up bound to (connector.hold.enrol, your Account)', client);
      }
      const stepUp = await stepUpService.consume(client, {
        token, principalId: input.accountId, action: HOLD_ENROL_STEP_UP_ACTION, targetId: input.accountId,
      });
      ({ enrolmentId, connectorId, issued } = await this.enrolWithin(client, {
        accountId: input.accountId, actor: input.actor, stepUp: { tokenId: stepUp.tokenId, method: stepUp.method },
      }));
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return {
      success: true,
      enrolment: { id: enrolmentId, connectorId, scopes: [HOLDS_WRITE_SCOPE] },
      // Shown ONCE: the plugin keeps it in its own secret store. Never logged.
      credential: { credentialId: issued.credentialId, keyId: issued.keyId, secretOnce: issued.fullKey, transport: 'api', scopes: [HOLDS_WRITE_SCOPE] },
    };
  }

  /**
   * The Account locked, and no live enrolment of it (409 HOLD_ENROLMENT_EXISTS):
   * the one check the direct door and the connector.hold_enrolment approval run.
   */
  async assertNoLiveEnrolment(client: PoolClient, accountId: string): Promise<void> {
    await client.query('SELECT 1 FROM principals WHERE id = $1::uuid FOR UPDATE', [accountId]);
    const existing = await client.query(
      'SELECT 1 FROM connector_hold_enrolments WHERE account_id = $1::uuid AND left_at IS NULL', [accountId]);
    if (existing.rows.length > 0) {
      throw new ConnectorHoldError(409, 'HOLD_ENROLMENT_EXISTS', 'This Account is already enrolled in Budgets; leave first to enrol again');
    }
  }

  /**
   * THE ENROLMENT'S OWN CORE, in the caller's transaction, after the caller
   * established the Account's own act (its login session on the direct door;
   * the Account as the decider of a connector.hold_enrolment approval) and
   * consumed its step-up, and ran assertNoLiveEnrolment: the hold Connector
   * registered, the enrolment row written, the credential issued through the
   * one credential policy, the audit row.
   */
  async enrolWithin(client: PoolClient, input: {
    accountId: string; actor: AuditActor; stepUp: { tokenId: string; method: string };
    credentialMetadata?: Record<string, unknown>; auditMetadata?: Record<string, unknown>;
  }): Promise<{ enrolmentId: string; connectorId: string; issued: { fullKey: string; credentialId: string; keyId: string } }> {
    const slug = `budgets-hold-${crypto.randomBytes(6).toString('hex')}`;
    const service = await serviceRegistry.register({
      slug, name: 'Budgets hold connector', kind: 'connector',
      description: 'The hold Connector of this Account for the Budgets plugin: it sets and clears holds on this Account\'s connectors only (holds:write).',
    }, input.accountId, { transaction: client });
    const paired = await client.query('SELECT principal_id::text AS principal_id FROM services WHERE id = $1', [service.id]);
    const connectorId = String(paired.rows[0]?.principal_id ?? '');
    if (!UUID.test(connectorId)) throw new ConnectorHoldError(500, 'HOLD_ENROLMENT_UNPAIRED', 'The hold Connector carries no paired principal; nothing was created');
    const enrolment = await client.query(
      `INSERT INTO connector_hold_enrolments (account_id, connector_id, enrolled_by) VALUES ($1, $2, $1) RETURNING id::text AS id`,
      [input.accountId, connectorId]);
    const enrolmentId = String(enrolment.rows[0].id);
    const issued = await principalService.issueCredential({
      principalId: connectorId, scopes: [HOLDS_WRITE_SCOPE], label: 'Budgets hold credential', transport: 'api',
      createdByPrincipalId: input.accountId,
      ...(input.credentialMetadata ? { metadata: input.credentialMetadata } : {}),
    }, input.actor, client);
    await auditService.record({
      action: 'connector.hold.enrol', actor: input.actor, resourceType: HOLD_ENROLMENT_AUDIT_RESOURCE_TYPE, resourceId: enrolmentId,
      metadata: { connectorId, credentialId: issued.credentialId, scopes: [HOLDS_WRITE_SCOPE], transport: 'api',
        stepUpTokenId: input.stepUp.tokenId, stepUpMethod: input.stepUp.method, ...(input.auditMetadata ?? {}) },
    }, client);
    return { enrolmentId, connectorId, issued };
  }

  /**
   * THE LEAVE'S OWN CORE, in the caller's transaction, on the live enrolment
   * the caller locked, after the Account's own act and its step-up: every
   * credential of the hold Connector revoked, the holder's open holds closed
   * `budget-removed`, the row marked left, the audit row.
   */
  async leaveWithin(client: PoolClient, input: {
    accountId: string; enrolment: { id: string; connector_id: string }; actor: AuditActor;
    stepUp: { tokenId: string; method: string }; auditMetadata?: Record<string, unknown>;
  }): Promise<{ enrolmentId: string; connectorId: string; revokedCredentials: string[]; closedHolds: Awaited<ReturnType<typeof connectorHoldService.closeHolderHolds>> }> {
    const row = input.enrolment;
    const credentials = await client.query(
      'SELECT id::text AS id FROM principal_credentials WHERE principal_id = $1::uuid AND revoked_at IS NULL ORDER BY id', [row.connector_id]);
    const revoked: string[] = [];
    for (const credential of credentials.rows) {
      if (await principalService.revokeCredentialById(String(credential.id), 'left Budgets (connector hold enrolment)', input.actor, client)) {
        revoked.push(String(credential.id));
      }
    }
    const closedHolds = await connectorHoldService.closeHolderHolds(client, String(row.connector_id));
    await client.query('UPDATE connector_hold_enrolments SET left_at = now(), left_by = $2 WHERE id = $1', [row.id, input.accountId]);
    await auditService.record({
      action: 'connector.hold.leave', actor: input.actor, resourceType: HOLD_ENROLMENT_AUDIT_RESOURCE_TYPE, resourceId: String(row.id),
      metadata: { connectorId: row.connector_id, revokedCredentials: revoked, closedHolds,
        stepUpTokenId: input.stepUp.tokenId, stepUpMethod: input.stepUp.method, ...(input.auditMetadata ?? {}) },
    }, client);
    return { enrolmentId: String(row.id), connectorId: String(row.connector_id), revokedCredentials: revoked, closedHolds };
  }

  /**
   * POST /connector-holds/enrolment/leave. One transaction: the live
   * enrolment locked (404), the step-up bound to (connector.hold.leave, the
   * enrolment) burned, every credential of the hold Connector revoked, the
   * holder's open holds closed `budget-removed`, the row marked left.
   */
  async leave(input: { accountId: string; actor: AuditActor; body: Record<string, unknown> }): Promise<Record<string, unknown>> {
    const extra = Object.keys(input.body).find((key) => key !== 'stepUpToken');
    if (extra) throw new ConnectorHoldError(400, 'HOLD_ENROLMENT_INVALID', `Unknown field: ${extra}`);
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const live = await client.query(
        `SELECT id::text AS id, connector_id::text AS connector_id FROM connector_hold_enrolments
          WHERE account_id = $1::uuid AND left_at IS NULL FOR UPDATE`, [input.accountId]);
      const row = live.rows[0];
      if (!row) throw new ConnectorHoldError(404, 'HOLD_ENROLMENT_NOT_FOUND', 'This Account is not enrolled in Budgets');
      const token = input.body.stepUpToken;
      if (typeof token !== 'string' || token.length === 0) {
        throw await stepUpRequiredError(input.accountId, HOLD_LEAVE_STEP_UP_ACTION, String(row.id),
          'Leaving Budgets needs a single-use step-up bound to (connector.hold.leave, the enrolment id)', client);
      }
      const stepUp = await stepUpService.consume(client, {
        token, principalId: input.accountId, action: HOLD_LEAVE_STEP_UP_ACTION, targetId: String(row.id),
      });
      const left = await this.leaveWithin(client, {
        accountId: input.accountId, enrolment: { id: String(row.id), connector_id: String(row.connector_id) }, actor: input.actor,
        stepUp: { tokenId: stepUp.tokenId, method: stepUp.method },
      });
      await client.query('COMMIT');
      return { success: true, enrolmentId: row.id, connectorId: row.connector_id, revokedCredentials: left.revokedCredentials, closedHolds: left.closedHolds };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** The Account's connectors a budget may name: every Connector under it except a hold Connector. */
  async connectors(viewer: ReadingViewer): Promise<Array<Record<string, unknown>>> {
    const rows = await this.db.query(
      `SELECT c.id::text AS id, c.handle, c.display_name, c.status, s.slug, s.name
         FROM principals c LEFT JOIN services s ON s.principal_id = c.id
        WHERE c.parent_principal_id = $1::uuid AND c.kind = 'service'
          AND NOT EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = c.id)
        ORDER BY c.handle, c.id LIMIT 500`, [viewer.accountId]);
    return rows.rows.map((r: any) => ({
      connectorId: r.id, handle: r.handle, displayName: r.display_name ?? null, status: r.status, serviceSlug: r.slug ?? null, serviceName: r.name ?? null,
    }));
  }

  /** Quota observations of the Account's connectors over [from, to), oldest first. */
  async observations(viewer: ReadingViewer, range: ReadRange & { windowId?: unknown }): Promise<{ observations: Array<Record<string, unknown>>; truncated: boolean }> {
    if (range.windowId !== undefined && (typeof range.windowId !== 'string' || !WINDOW_ID.test(range.windowId))) {
      throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_READ_INVALID', 'windowId must be a window id (a-z, 0-9, _ and -)');
    }
    const params: unknown[] = [viewer.accountId, range.from, range.to];
    const clauses = ['o.account_id = $1::uuid', activeConnectorAccountSql('o.connector_id', '$1::uuid'),
      'o.observed_at >= $2::timestamptz', 'o.observed_at < $3::timestamptz'];
    if (range.connectorId) { params.push(range.connectorId); clauses.push(`o.connector_id = $${params.length}::uuid`); }
    if (typeof range.windowId === 'string') { params.push(range.windowId); clauses.push(`o.window_id = $${params.length}`); }
    params.push(READ_ROW_LIMIT + 1);
    const rows = await this.db.query(
      `SELECT o.connector_id::text AS connector_id, o.provider, o.provider_account_id, o.window_id, o.used, o."limit", o.unit,
              o.duration_minutes, o.resets_at, o.observed_at
         FROM usage_quota_observations o
        WHERE ${clauses.join(' AND ')}
        ORDER BY o.observed_at, o.connector_id, o.provider, o.provider_account_id, o.window_id
        LIMIT $${params.length}`, params);
    return {
      truncated: rows.rows.length > READ_ROW_LIMIT,
      observations: rows.rows.slice(0, READ_ROW_LIMIT).map((r: any) => ({
        connectorId: r.connector_id, provider: r.provider, providerAccountId: r.provider_account_id, windowId: r.window_id,
        used: Number(r.used), limit: Number(r.limit), unit: r.unit, durationMinutes: r.duration_minutes === null ? null : Number(r.duration_minutes),
        resetsAt: iso(r.resets_at), observedAt: iso(r.observed_at),
      })),
    };
  }

  /** Per-connector hourly usage rollups over [from, to) from the stored telemetry envelopes (design 3.3). */
  async rollups(viewer: ReadingViewer, range: ReadRange): Promise<Record<string, unknown>> {
    return telemetryProjectionService.connectorUsageRollup({ kind: 'account', accountId: viewer.accountId }, {
      from: new Date(range.from), to: new Date(range.to), connectorId: range.connectorId, limit: READ_ROW_LIMIT,
    });
  }

  /**
   * Release windows: the holder reads the windows of ITS OWN holds (without
   * the releaser's id, as a bearer reads a hold); the Account reads every
   * window on its connectors. Active ones only unless `state=all`.
   */
  async releaseWindows(viewer: ReadingViewer, query: { connectorId: string | null; state?: unknown }): Promise<Array<Record<string, unknown>>> {
    const state = query.state === undefined ? 'active' : query.state;
    if (state !== 'active' && state !== 'all') throw new ConnectorHoldError(400, 'CONNECTOR_HOLD_READ_INVALID', 'state must be active or all');
    const params: unknown[] = [viewer.accountId];
    const clauses = ['h.account_id = $1::uuid'];
    if (viewer.holderConnectorId) { params.push(viewer.holderConnectorId); clauses.push(`w.holder_principal_id = $${params.length}::uuid`); }
    if (query.connectorId) { params.push(query.connectorId); clauses.push(`w.connector_id = $${params.length}::uuid`); }
    if (state === 'active') clauses.push('w.until_at > now()');
    const rows = await this.db.query(
      `SELECT w.hold_id::text AS hold_id, w.connector_id::text AS connector_id, h.holder_kind, h.reason_code, w.released_by::text AS released_by,
              w.released_at, w.extra_share, w.extra_amount, w.until_at, (w.until_at > now()) AS active
         FROM connector_hold_release_windows w JOIN connector_holds h ON h.id = w.hold_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY w.released_at DESC, w.hold_id LIMIT 500`, params);
    return rows.rows.map((r: any) => ({
      holdId: r.hold_id, connectorId: r.connector_id, holderKind: r.holder_kind, reasonCode: r.reason_code,
      releasedBy: viewer.holderConnectorId ? null : (r.released_by ?? null), releasedAt: iso(r.released_at),
      extraShare: r.extra_share === null ? null : Number(r.extra_share), extraAmount: r.extra_amount === null ? null : Number(r.extra_amount),
      until: iso(r.until_at), active: r.active === true,
    }));
  }

  /**
   * GET /connector-holds/holder/readings (design 3.3, N9): everything one
   * evaluator pass needs for the holder's Account in ONE read: its connectors,
   * the holder's own open holds, the active release windows, and the
   * observations and rollups over [from, to).
   */
  async readings(viewer: ReadingViewer, range: ReadRange): Promise<Record<string, unknown>> {
    const now = await this.db.query('SELECT now() AS now');
    const holds = viewer.holderConnectorId ? await this.db.query(
      `SELECT id::text AS id, connector_id::text AS connector_id, reason_code, agents_only, opened_at, expires_at,
              (expires_at IS NULL OR expires_at > now()) AS in_force
         FROM connector_holds WHERE holder_principal_id = $1::uuid AND account_id = $2::uuid AND closed_at IS NULL
        ORDER BY opened_at, id`, [viewer.holderConnectorId, viewer.accountId]) : { rows: [] as any[] };
    const observations = await this.observations(viewer, range);
    return {
      schemaVersion: HOLD_READINGS_SCHEMA,
      asOf: iso(now.rows[0].now),
      from: range.from, to: range.to,
      connectors: await this.connectors(viewer),
      holds: holds.rows.map((r: any) => ({ id: r.id, connectorId: r.connector_id, reasonCode: r.reason_code, agentsOnly: r.agents_only === true,
        openedAt: iso(r.opened_at), expiresAt: iso(r.expires_at), inForce: r.in_force === true })),
      releaseWindows: await this.releaseWindows(viewer, { connectorId: range.connectorId }),
      observations: observations.observations,
      observationsTruncated: observations.truncated,
      rollups: await this.rollups(viewer, range),
    };
  }

  /** Storage hygiene (design 3.3, N7): observations past the configured retention. Bounded per call. */
  async pruneObservations(q: Pick<Pool, 'query'> | PoolClient = this.db): Promise<number> {
    const result = await q.query(
      `DELETE FROM usage_quota_observations WHERE ctid IN (
         SELECT ctid FROM usage_quota_observations
          WHERE observed_at < now() - make_interval(days => $1::int) LIMIT 50000)`, [usageQuotaObservationRetentionDays()]);
    return result.rowCount ?? 0;
  }
}

export const connectorHoldEnrolmentService = new ConnectorHoldEnrolmentService();
