/**
 * NotificationEndpointService — RH-P3.C8 & F8 v1.1 (§4.2, §6, E1085):
 * per-person endpoint configuration and exception-event dispatch.
 *
 * E1085 INVARIANT: outbound webhooks NEVER receive any approval event
 * (approval.requested, approval.decided, or any objectType === 'approval').
 *
 * SSRF HARDENING: webhook targets are validated at upsert and dial time
 * through outboundAddressPolicy + DNS-pinned deliverOutboundWithSsrfPolicy
 * with redirects disabled.
 *
 * REPLICA-SAFE FLOOR: 60s per-endpoint interval floor is backed by
 * notification_dispatch_rate in PostgreSQL (no process-local Map).
 */
import crypto from 'crypto';
import { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { auditService, AuditActor } from './AuditService';
import { logCaughtWarning } from '../utils/secretSafeLog';
import {
  deliverOutboundWithSsrfPolicy,
  OutboundSsrfError,
  resolveAndValidateOutboundTarget,
  type OutboundDeliveryRequest,
  type OutboundDeliveryResult,
} from '../utils/outboundHttp';

export interface NotificationEndpointTransactionContext {
  client: PoolClient;
  ledger: Record<string, unknown>;
}

export class NotificationEndpointValidationError extends Error {
  readonly code = 'INVALID_ENDPOINT';

  constructor(message: string) {
    super(message);
    this.name = 'NotificationEndpointValidationError';
  }
}

export const NOTIFICATION_ENDPOINT_KINDS = ['webhook', 'email'] as const;
export type NotificationEndpointKind = (typeof NOTIFICATION_ENDPOINT_KINDS)[number];

/** Bounded outbound call: a slow receiver must not wedge the sweep. */
export const NOTIFICATION_DISPATCH_TIMEOUT_MS = 5_000;
/** Per-endpoint interval floor — the human-path loop guard. */
export const NOTIFICATION_DISPATCH_MIN_INTERVAL_MS = 60_000;

export interface NotificationEndpoint {
  id: string;
  principalId: string;
  kind: NotificationEndpointKind;
  target: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ExceptionNotice {
  name: string;        // e.g. 'task.stuck' — ratified derived-event names only
  objectType: string;  // 'task'
  objectId: string;
  reason?: string;     // coarse derivation reason ('lease_expired' | 'status_stale')
  occurredAt: string;
}

function isApprovalNotice(notice: ExceptionNotice): boolean {
  return notice.objectType === 'approval' || notice.name.startsWith('approval.');
}

function mapRow(row: any): NotificationEndpoint {
  return {
    id: String(row.id),
    principalId: String(row.principal_id),
    kind: row.kind,
    target: String(row.target),
    enabled: Boolean(row.enabled),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export type OutboundDeliverFn = (req: OutboundDeliveryRequest) => Promise<OutboundDeliveryResult>;

export class NotificationEndpointService {
  constructor(
    private readonly pool: Pool = defaultPool,
    private readonly deliverOutbound: OutboundDeliverFn = deliverOutboundWithSsrfPolicy,
  ) {}

  async list(): Promise<NotificationEndpoint[]> {
    const result = await this.pool.query(
      `SELECT id, principal_id, kind, target, enabled, created_at, updated_at
         FROM notification_endpoints
        ORDER BY principal_id, kind`,
    );
    return result.rows.map(mapRow);
  }

  static destinationIdentity(kind: NotificationEndpointKind, target: string): string | null {
    try {
      if (kind === 'webhook') {
        const url = new URL(target);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        return url.host || null;
      }
      const parts = target.split('@');
      if (parts.length !== 2) return null;
      const [local, domain] = parts;
      if (!local || !/^[^\s@]+\.[^\s@]+$/.test(domain)) return null;
      return domain;
    } catch {
      return null;
    }
  }

  async upsert(
    input: { principalId: string; kind: NotificationEndpointKind; target: string; enabled: boolean },
    actor: AuditActor,
    within?: NotificationEndpointTransactionContext,
  ): Promise<NotificationEndpoint> {
    const destination = NotificationEndpointService.destinationIdentity(input.kind, input.target);
    if (destination === null) {
      throw new NotificationEndpointValidationError(
        input.kind === 'webhook'
          ? 'a webhook target must be a parseable http(s) URL'
          : 'an email target must be a plain address with a dotted domain',
      );
    }
    if (input.kind === 'webhook') {
      try {
        await resolveAndValidateOutboundTarget(input.target, {
          allowHttpInNonProd: true,
          requireResolvableDns: process.env.NODE_ENV === 'production',
        });
      } catch (err) {
        if (err instanceof OutboundSsrfError) {
          throw new NotificationEndpointValidationError(err.message);
        }
        throw err;
      }
    }
    const client = within ? within.client : await this.pool.connect();
    try {
      if (!within) await client.query('BEGIN');
      const result = await client.query(
        `INSERT INTO notification_endpoints (principal_id, kind, target, enabled)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (principal_id, kind) DO UPDATE
           SET target = EXCLUDED.target,
               enabled = EXCLUDED.enabled,
               updated_at = NOW()
         RETURNING id, principal_id, kind, target, enabled, created_at, updated_at`,
        [input.principalId, input.kind, input.target, input.enabled],
      );
      const row = mapRow(result.rows[0]);
      await auditService.record({
        action: 'notification_endpoint.set',
        actor,
        resourceType: 'principal',
        resourceId: row.principalId,
        metadata: {
          kind: row.kind,
          enabled: row.enabled,
          endpointId: row.id,
          destination,
          ...(within?.ledger ?? {}),
        },
      }, client);
      if (!within) await client.query('COMMIT');
      return row;
    } catch (error) {
      if (!within) await client.query('ROLLBACK');
      throw error;
    } finally {
      if (!within) client.release();
    }
  }

  async remove(
    id: string,
    actor: AuditActor,
    within?: NotificationEndpointTransactionContext,
  ): Promise<boolean> {
    const client = within ? within.client : await this.pool.connect();
    try {
      if (!within) await client.query('BEGIN');
      const result = await client.query(
        `DELETE FROM notification_endpoints WHERE id = $1
         RETURNING id, principal_id, kind, target, enabled`,
        [id],
      );
      if (result.rows.length === 0) {
        if (!within) await client.query('ROLLBACK');
        return false;
      }
      await auditService.record({
        action: 'notification_endpoint.removed',
        actor,
        resourceType: 'principal',
        resourceId: String(result.rows[0].principal_id),
        metadata: {
          kind: result.rows[0].kind,
          enabled: Boolean(result.rows[0].enabled),
          endpointId: id,
          destination: NotificationEndpointService.destinationIdentity(result.rows[0].kind, String(result.rows[0].target)),
          ...(within?.ledger ?? {}),
        },
      }, client);
      if (!within) await client.query('COMMIT');
      return true;
    } catch (error) {
      if (!within) await client.query('ROLLBACK');
      throw error;
    } finally {
      if (!within) client.release();
    }
  }

  async dispatchException(notice: ExceptionNotice): Promise<number> {
    if (isApprovalNotice(notice)) return 0;
    let endpoints: NotificationEndpoint[] = [];
    try {
      const result = await this.pool.query(
        `SELECT id, principal_id, kind, target, enabled, created_at, updated_at
           FROM notification_endpoints
          WHERE enabled AND kind = 'webhook'`,
      );
      endpoints = result.rows.map(mapRow);
    } catch (err) {
      logCaughtWarning('[NotificationEndpointService] endpoint lookup failed:', err);
      return 0;
    }
    return this.deliver(endpoints, notice);
  }

  async dispatchToPrincipal(principalId: string, notice: ExceptionNotice): Promise<number> {
    if (isApprovalNotice(notice)) return 0;
    let endpoints: NotificationEndpoint[] = [];
    try {
      const result = await this.pool.query(
        `SELECT id, principal_id, kind, target, enabled, created_at, updated_at
           FROM notification_endpoints
          WHERE enabled AND kind = 'webhook' AND principal_id = $1`,
        [principalId],
      );
      endpoints = result.rows.map(mapRow);
    } catch (err) {
      logCaughtWarning('[NotificationEndpointService] endpoint lookup failed:', err);
      return 0;
    }
    return this.deliver(endpoints, notice, { floor: false });
  }

  private async claimDispatchRateSlot(endpointId: string): Promise<boolean> {
    const claimed = await this.pool.query(
      `INSERT INTO notification_dispatch_rate (endpoint_id, last_dispatched_at)
       VALUES ($1, NOW())
       ON CONFLICT (endpoint_id) DO UPDATE
          SET last_dispatched_at = NOW()
        WHERE notification_dispatch_rate.last_dispatched_at <= NOW() - ($2 * INTERVAL '1 millisecond')
       RETURNING endpoint_id`,
      [endpointId, NOTIFICATION_DISPATCH_MIN_INTERVAL_MS],
    );
    return (claimed.rows?.length ?? 0) > 0;
  }

  private async recordDeliveryOutcome(
    endpoint: NotificationEndpoint,
    notice: ExceptionNotice,
    outcome: OutboundDeliveryResult,
  ): Promise<void> {
    try {
      const idempotencyKey = crypto
        .createHash('sha256')
        .update(`${endpoint.id}:${notice.name}:${notice.objectType}:${notice.objectId}:${notice.occurredAt}`)
        .digest('hex')
        .slice(0, 64);
      await this.pool.query(
        `INSERT INTO gateway_outbound_deliveries (
           channel_kind, target_id, idempotency_key, event_name, object_type, object_id,
           attempts, delivered_at, last_http_status, last_error_code
         ) VALUES (
           'notification_webhook', $1, $2, $3, $4, $5,
           1, CASE WHEN $6 THEN NOW() ELSE NULL END, $7, $8
         )
         ON CONFLICT (channel_kind, target_id, idempotency_key) DO UPDATE
           SET attempts = gateway_outbound_deliveries.attempts + 1,
               delivered_at = COALESCE(gateway_outbound_deliveries.delivered_at, EXCLUDED.delivered_at),
               last_http_status = EXCLUDED.last_http_status,
               last_error_code = EXCLUDED.last_error_code,
               updated_at = NOW()`,
        [
          endpoint.id,
          idempotencyKey,
          notice.name,
          notice.objectType,
          notice.objectId,
          outcome.ok,
          outcome.status,
          outcome.errorCode,
        ],
      );
    } catch {
      // Best-effort ledgering when DB schema/mock omits ledger table.
    }
  }

  private async deliver(endpoints: NotificationEndpoint[], notice: ExceptionNotice, options: { floor: boolean } = { floor: true }): Promise<number> {
    if (isApprovalNotice(notice)) return 0;
    let dispatched = 0;
    for (const endpoint of endpoints) {
      if (endpoint.kind !== 'webhook') continue;
      if (options.floor) {
        try {
          const allowed = await this.claimDispatchRateSlot(endpoint.id);
          if (!allowed) continue;
        } catch (err) {
          logCaughtWarning('[NotificationEndpointService] rate check failed:', err);
          continue;
        }
      }
      try {
        const outcome = await this.deliverOutbound({
          url: endpoint.target,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: notice.name,
            objectType: notice.objectType,
            objectId: notice.objectId,
            ...(notice.reason ? { reason: notice.reason } : {}),
            occurredAt: notice.occurredAt,
          }),
          timeoutMs: NOTIFICATION_DISPATCH_TIMEOUT_MS,
          allowHttpInNonProd: true,
        });
        await this.recordDeliveryOutcome(endpoint, notice, outcome);
        if (outcome.ok) {
          dispatched += 1;
        } else {
          logCaughtWarning('[NotificationEndpointService] webhook dispatch refused/failed:', outcome.error ?? outcome.errorCode);
        }
      } catch (err) {
        logCaughtWarning('[NotificationEndpointService] webhook dispatch failed:', err);
      }
    }
    return dispatched;
  }
}

export const notificationEndpointService = new NotificationEndpointService();
