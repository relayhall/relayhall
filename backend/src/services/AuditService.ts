import { pool } from '../db/connection';
import { currentCliHandoff } from '../utils/cliHandoffContext';
import { currentIngressTransport } from '../utils/auditTransportContext';
import { currentGatewayOboContext } from '../utils/gatewayOboContext';

interface Queryable {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

/**
 * In step with the `audit_events_auth_method_check` CHECK (migration 087,
 * widened by 174). `cli_session` is a request authenticated by a CLI act
 * session (CLI step-up design §7.3, §8); no authentication path produces it
 * until slice CS-2, and migration 174 refuses a `cli_session` row that does not
 * also carry transport `cli`, its hand-off id and its requester.
 */
export type AuditAuthMethod =
  | 'local_admin' | 'dashboard_jwt' | 'principal_api_key'
  | 'legacy_api_key' | 'reports_read_key' | 'session' | 'system' | 'unknown'
  | 'cli_session' | 'gateway_obo';

export interface AuditActor {
  principalId?: string | null;
  handle: string;
  authMethod: AuditAuthMethod;
  credentialId?: string | null;
}

export interface AuditWrite {
  action: string;
  actor: AuditActor;
  resourceType: string;
  resourceId?: string | null;
  outcome?: 'success' | 'denied';
  metadata?: Record<string, unknown>;
  /**
   * CLI step-up §8 (CS-2): the hand-off a lifecycle row belongs to and the
   * principal that requested it. Server-derived by the hand-off routes only.
   * A `cli_session` row never needs it: it takes both from the act session's
   * own request context.
   */
  handoff?: { handoffId: string; requestedByPrincipalId: string; transport: 'api' };
}

export type AuditTransport = 'api' | 'mcp' | 'cli';

export interface AuditEvent {
  id: string;
  occurredAt: string;
  action: string;
  outcome: 'success' | 'denied';
  actorPrincipalId: string | null;
  actorHandle: string;
  authMethod: AuditAuthMethod;
  credentialId: string | null;
  resourceType: string;
  resourceId: string | null;
  metadata: Record<string, unknown>;
  transport?: AuditTransport;
  handoffId?: string;
  requestedByPrincipalId?: string;
  viaGatewayServiceId?: string;
  viaGatewaySlug?: string | null;
  gatewayOboCredentialId?: string;
  gatewayVenueRef?: string;
}

function mapRow(row: any): AuditEvent {
  return {
    id: String(row.id),
    occurredAt: new Date(row.occurred_at).toISOString(),
    action: String(row.action),
    outcome: row.outcome,
    actorPrincipalId: row.actor_principal_id ?? null,
    actorHandle: String(row.actor_handle),
    authMethod: row.auth_method,
    credentialId: row.credential_id ?? null,
    resourceType: String(row.resource_type),
    resourceId: row.resource_id ?? null,
    metadata: row.metadata ?? {},
    // CLI step-up §8: present only on the rows that carry them, so every
    // existing reader sees exactly the shape it saw before migration 174.
    ...(row.transport ? { transport: row.transport as AuditTransport } : {}),
    ...(row.handoff_id ? { handoffId: String(row.handoff_id) } : {}),
    ...(row.requested_by_principal_id ? { requestedByPrincipalId: String(row.requested_by_principal_id) } : {}),
    ...(row.via_gateway_service_id ? { viaGatewayServiceId: String(row.via_gateway_service_id) } : {}),
    ...(row.via_gateway_slug !== undefined && row.via_gateway_slug !== null ? { viaGatewaySlug: String(row.via_gateway_slug) } : {}),
    ...(row.gateway_obo_credential_id ? { gatewayOboCredentialId: String(row.gateway_obo_credential_id) } : {}),
    ...(row.gateway_venue_ref ? { gatewayVenueRef: String(row.gateway_venue_ref) } : {}),
  };
}

/**
 * CLI step-up §8 (CS-2): the hand-off columns of one row, server-derived.
 * A `cli_session` row takes them from the act session's request context (the
 * only place `cli_session` is ever produced); a hand-off lifecycle row passes
 * them explicitly. Every other row takes the request's ingress transport
 * (`api` or `mcp`) and leaves the two hand-off columns NULL.
 */
function handoffColumns(write: AuditWrite): { transport: AuditTransport | null; handoffId: string | null; requestedBy: string | null } {
  if (write.actor.authMethod === 'cli_session') {
    const context = currentCliHandoff();
    // No context: the CHECK refuses the row, which is the fail-closed answer.
    return context
      ? { transport: 'cli', handoffId: context.handoffId, requestedBy: context.requestedByPrincipalId }
      : { transport: null, handoffId: null, requestedBy: null };
  }
  if (write.handoff) {
    return { transport: write.handoff.transport, handoffId: write.handoff.handoffId, requestedBy: write.handoff.requestedByPrincipalId };
  }
  // §8 "`mcp` from MCP provenance; `api` otherwise": the ingress the request
  // came through (utils/auditTransportContext). A `system` actor, and any row
  // written outside a request (a sweep, a startup task), came through no
  // ingress and stays NULL.
  const ingress = write.actor.authMethod === 'system' ? undefined : currentIngressTransport();
  return { transport: ingress ?? null, handoffId: null, requestedBy: null };
}

function gatewayOboColumns(write: AuditWrite): {
  viaGatewayServiceId: string | null;
  gatewayOboCredentialId: string | null;
  gatewayVenueRef: string | null;
} {
  if (write.actor.authMethod !== 'gateway_obo') {
    return { viaGatewayServiceId: null, gatewayOboCredentialId: null, gatewayVenueRef: null };
  }
  const ctx = currentGatewayOboContext();
  return ctx
    ? {
        viaGatewayServiceId: ctx.gatewayServiceId,
        gatewayOboCredentialId: ctx.credentialId,
        gatewayVenueRef: ctx.venueRef,
      }
    : { viaGatewayServiceId: null, gatewayOboCredentialId: null, gatewayVenueRef: null };
}

export class AuditService {
  async record(write: AuditWrite, queryable: Queryable = pool): Promise<AuditEvent> {
    const handoff = handoffColumns(write);
    const gatewayObo = gatewayOboColumns(write);
    const result = await queryable.query(
      `INSERT INTO audit_events
         (action, outcome, actor_principal_id, actor_handle, auth_method,
          credential_id, resource_type, resource_id, metadata,
          transport, handoff_id, requested_by_principal_id,
          via_gateway_service_id, gateway_obo_credential_id, gateway_venue_ref)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::uuid, $12::uuid, $13::uuid, $14::uuid, $15)
       RETURNING *`,
      [
        write.action,
        write.outcome ?? 'success',
        write.actor.principalId ?? null,
        write.actor.handle || 'unknown',
        write.actor.authMethod,
        write.actor.credentialId ?? null,
        write.resourceType,
        write.resourceId ?? null,
        JSON.stringify(write.metadata ?? {}),
        handoff.transport,
        handoff.handoffId,
        handoff.requestedBy,
        gatewayObo.viaGatewayServiceId,
        gatewayObo.gatewayOboCredentialId,
        gatewayObo.gatewayVenueRef,
      ],
    );
    const row = result.rows?.[0] ?? {
      id: '00000000-0000-0000-0000-000000000000',
      occurred_at: new Date(),
      action: write.action,
      outcome: write.outcome ?? 'success',
      actor_principal_id: write.actor.principalId ?? null,
      actor_handle: write.actor.handle || 'unknown',
      auth_method: write.actor.authMethod,
      credential_id: write.actor.credentialId ?? null,
      resource_type: write.resourceType,
      resource_id: write.resourceId ?? null,
      metadata: write.metadata ?? {},
      transport: handoff.transport,
      handoff_id: handoff.handoffId,
      requested_by_principal_id: handoff.requestedBy,
      via_gateway_service_id: gatewayObo.viaGatewayServiceId,
      gateway_obo_credential_id: gatewayObo.gatewayOboCredentialId,
      gateway_venue_ref: gatewayObo.gatewayVenueRef,
    };
    const event = mapRow(row);
    // The act's own rows, so the hand-off records its outcome audit id (§6.5).
    if (write.actor.authMethod === 'cli_session') currentCliHandoff()?.auditIds.push(event.id);
    return event;
  }

  async list(input: {
    limit: number;
    before?: string;
    action?: string;
    /** The HEAD of an action, so a person can browse one family (card 96aeacb7). */
    actionPrefix?: string;
    outcome?: 'success' | 'denied';
    /** Half-open window [since, until) over `occurred_at`, UTC ISO-8601. */
    since?: string;
    until?: string;
    actorPrincipalId?: string;
    resourceType?: string;
    resourceId?: string;
    viaGateway?: string;
  }): Promise<{ events: AuditEvent[]; nextCursor: string | null }> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    if (input.before) {
      const p = bind(input.before);
      clauses.push(`(ae.occurred_at, ae.id) < (SELECT occurred_at, id FROM audit_events WHERE id = ${p}::uuid)`);
    }
    if (input.action) clauses.push(`ae.action = ${bind(input.action)}`);
    if (input.actionPrefix) {
      // `left(action, length($n)) = $n`, NOT `action LIKE $n || '%'`.
      //
      // The action alphabet (migration 087's CHECK) contains `_`, and `_` is a
      // single-character LIKE wildcard. A LIKE prefix would therefore make
      // `task_arm` match `taskXarm` — a widening produced by punctuation, on
      // the surface whose whole job is to report exactly what happened. `left`
      // has no pattern language at all, so the parameter cannot be a pattern.
      //
      // HONEST COST: this predicate cannot use ix_audit_events_action_order, so
      // a prefix that matches little makes PostgreSQL walk further down
      // ix_audit_events_order before filling the page. The bounded LIMIT (<=200
      // + 1) caps the work, and the exact `action` filter — which does use that
      // index — remains available beside it.
      const p = bind(input.actionPrefix);
      clauses.push(`left(ae.action, length(${p})) = ${p}`);
    }
    if (input.outcome) clauses.push(`ae.outcome = ${bind(input.outcome)}`);
    // Half-open, so adjacent windows tile the ledger exactly once: an
    // inclusive upper bound either double-counts or drops an event landing on
    // the boundary, and `occurred_at` has sub-second precision.
    if (input.since) clauses.push(`ae.occurred_at >= ${bind(input.since)}::timestamptz`);
    if (input.until) clauses.push(`ae.occurred_at < ${bind(input.until)}::timestamptz`);
    if (input.actorPrincipalId) clauses.push(`ae.actor_principal_id = ${bind(input.actorPrincipalId)}::uuid`);
    if (input.resourceType) clauses.push(`ae.resource_type = ${bind(input.resourceType)}`);
    if (input.resourceId) clauses.push(`ae.resource_id = ${bind(input.resourceId)}`);
    if (input.viaGateway) {
      if (input.viaGateway === 'any') {
        clauses.push('ae.via_gateway_service_id IS NOT NULL');
      } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.viaGateway)) {
        clauses.push(`ae.via_gateway_service_id = ${bind(input.viaGateway)}::uuid`);
      } else {
        clauses.push(`gws.slug = ${bind(input.viaGateway)}`);
      }
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitParam = bind(input.limit + 1);
    const result = await pool.query(
      `SELECT ae.*, gws.slug AS via_gateway_slug
       FROM audit_events ae
       LEFT JOIN services gws ON gws.id = ae.via_gateway_service_id
       ${where}
       ORDER BY ae.occurred_at DESC, ae.id DESC LIMIT ${limitParam}`,
      params,
    );
    const hasMore = result.rows.length > input.limit;
    const rows = hasMore ? result.rows.slice(0, input.limit) : result.rows;
    return {
      events: rows.map(mapRow),
      nextCursor: hasMore && rows.length ? String(rows[rows.length - 1].id) : null,
    };
  }
}

export const auditService = new AuditService();
