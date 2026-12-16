/**
 * ConnectorAlertsService — F6 (card 125fbef7 / E1546 M3):
 * Derived read-time credential-expiry (`credential_expiry`) and stale-connector
 * telemetry (`connector_stale`) Action Center alerts, per-Connector stale alert
 * mute toggle (`principals.stale_alert_muted`), and guarded optional ID-only
 * background webhook notifications.
 *
 * Design guarantees (`designs/2026-12-08-f6-credential-expiry-stale-connector-alerts.md`):
 *   - Q1: Pre-expiry warning window defaults to 7 days (`RELAYHALL_CREDENTIAL_EXPIRY_WARN_HOURS=168`);
 *         post-expiry retention defaults to 30 days (`RELAYHALL_CREDENTIAL_EXPIRED_GRACE_DAYS=30`),
 *         clearing immediately upon revocation, rotation/replacement on `(principal_id, transport)`,
 *         or principal disablement/retirement/termination.
 *   - Q2: Stale telemetry threshold defaults to 24 hours (`TELEMETRY_CONNECTOR_ALERT_STALE_MS=86400000`)
 *         after prior telemetry success within 90 days (or `session_adapter_health.last_success_at`),
 *         with per-Connector `stale_alert_muted` support. Dormant Connectors never alert.
 *   - Q3: Action Center + Bell surface first (`notification_action_seen` migration 243);
 *         optional ID-only webhooks guarded behind `RELAYHALL_EXPIRY_STALE_ALERT_WEBHOOKS_ENABLED`
 *         and multi-pod `withPgAdvisoryLock('relayhall.sweeper.credentialExpiryAlerts', ...)`.
 *   - Fail-closed runtime switch: `RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED` (default false unless
 *     'true' | 'on' | '1').
 *   - Never exposes `secret_hash`, `secret_ciphertext`, `key_id`, hostnames, or file paths.
 */
import crypto from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { deliverOutboundWithSsrfPolicy } from '../utils/outboundHttp';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export const DEFAULT_CREDENTIAL_EXPIRY_WARN_HOURS = 168; // 7 days (Q1)
export const DEFAULT_CREDENTIAL_EXPIRED_GRACE_DAYS = 30;  // 30 days (Q1)
export const DEFAULT_TELEMETRY_CONNECTOR_ALERT_STALE_MS = 24 * 60 * 60 * 1000; // 24h (Q2)
export const TELEMETRY_ALERT_PRIOR_WINDOW_DAYS = 90;

export function isExpiryStaleAlertsEnabled(): boolean {
  const raw = (process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED ?? '').trim().toLowerCase();
  return raw === 'true' || raw === 'on' || raw === '1';
}

export function isExpiryStaleAlertWebhooksEnabled(): boolean {
  const raw = (process.env.RELAYHALL_EXPIRY_STALE_ALERT_WEBHOOKS_ENABLED ?? '').trim().toLowerCase();
  return raw === 'true' || raw === 'on' || raw === '1';
}

export function credentialExpiryWarnHours(): number {
  const raw = Number(process.env.RELAYHALL_CREDENTIAL_EXPIRY_WARN_HOURS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_CREDENTIAL_EXPIRY_WARN_HOURS;
  return Math.min(raw, 24 * 365);
}

export function credentialExpiredGraceDays(): number {
  const raw = Number(process.env.RELAYHALL_CREDENTIAL_EXPIRED_GRACE_DAYS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_CREDENTIAL_EXPIRED_GRACE_DAYS;
  return Math.min(raw, 365);
}

export function telemetryConnectorAlertStaleMs(): number {
  const raw = Number(process.env.TELEMETRY_CONNECTOR_ALERT_STALE_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TELEMETRY_CONNECTOR_ALERT_STALE_MS;
  return raw;
}

export interface CredentialExpiryAlertRow {
  itemKey: string;
  kind: 'credential_expiry';
  credentialId: string;
  principalId: string;
  principalHandle: string;
  principalKind: 'service' | 'agent';
  accountPrincipalId: string | null;
  serviceId: string | null;
  subjectTitle: string;
  transport: string;
  expiresAt: string;
  since: string;
  sinceUs: string;
  state: 'expiring' | 'expired';
}

export interface ConnectorStaleAlertRow {
  itemKey: string;
  kind: 'connector_stale';
  principalId: string;
  principalHandle: string;
  accountPrincipalId: string | null;
  serviceId: string | null;
  subjectTitle: string;
  lastSuccessAt: string;
  since: string;
  sinceUs: string;
  state: 'stale';
}

export interface StaleAlertEvalSummary {
  enabled: boolean;
  credentialExpiryCount: number;
  connectorStaleCount: number;
  webhooksAttempted: number;
  webhooksDelivered: number;
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

export class ConnectorAlertsService {
  // Process-local dedup per occurrence (itemKey|state|since) for optional webhook dispatches
  // when enabled alongside the multi-pod advisory lock.
  private readonly deliveredOccurrences = new Map<string, number>();

  constructor(private readonly pool: Pool = defaultPool) {}

  async listCredentialExpiryAlerts(
    viewer: { principalId: string; includeEstate: boolean },
    now: Date = new Date(),
    q: Queryable = this.pool,
  ): Promise<CredentialExpiryAlertRow[]> {
    if (!isExpiryStaleAlertsEnabled()) return [];
    const warnMs = Math.round(credentialExpiryWarnHours() * 3_600_000);
    const graceMs = Math.round(credentialExpiredGraceDays() * 86_400_000);

    const params: unknown[] = [viewer.principalId, now.toISOString(), warnMs, graceMs];
    const scopePredicate = viewer.includeEstate
      ? 'TRUE'
      : 'p.id IN (SELECT id FROM my_subtree)';

    const res = await q.query(
      `WITH RECURSIVE my_subtree(id) AS (
         SELECT id FROM principals WHERE id = $1::uuid
         UNION
         SELECT c.id FROM principals c JOIN my_subtree s ON c.parent_principal_id = s.id
       )
       SELECT pc.id::text AS credential_id,
              pc.principal_id::text AS principal_id,
              p.handle AS principal_handle,
              p.display_name AS principal_display_name,
              p.kind AS principal_kind,
              CASE WHEN p.kind = 'service' THEN p.parent_principal_id::text
                   ELSE parent_p.parent_principal_id::text END AS account_principal_id,
              pc.transport,
              pc.expires_at,
              s.id::text AS service_id,
              s.name AS service_name,
              CASE WHEN pc.expires_at <= $2::timestamptz THEN 'expired' ELSE 'expiring' END AS alert_state,
              CASE WHEN pc.expires_at <= $2::timestamptz
                   THEN pc.expires_at
                   ELSE (pc.expires_at - ($3::bigint * interval '1 millisecond'))
              END AS alert_since,
              (EXTRACT(EPOCH FROM (
                CASE WHEN pc.expires_at <= $2::timestamptz
                     THEN pc.expires_at
                     ELSE (pc.expires_at - ($3::bigint * interval '1 millisecond'))
                END
              )) * 1000000)::bigint::text AS since_us
         FROM principal_credentials pc
         JOIN principals p ON p.id = pc.principal_id
         LEFT JOIN principals parent_p ON parent_p.id = p.parent_principal_id
         LEFT JOIN services s ON s.principal_id = CASE WHEN p.kind = 'service' THEN p.id ELSE p.parent_principal_id END
        WHERE ${scopePredicate}
          AND p.kind IN ('service', 'agent')
          AND p.status = 'active'
          AND p.terminated_at IS NULL
          AND NOT p.legacy_identity
          AND (p.kind = 'service' OR (p.kind = 'agent' AND parent_p.status = 'active' AND parent_p.terminated_at IS NULL))
          AND COALESCE(s.status, 'published') <> 'retired'
          AND NOT EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = p.id)
          AND pc.revoked_at IS NULL
          AND pc.grace_until IS NULL
          AND pc.credential_type NOT IN ('password', 'obo_token')
          AND pc.expires_at IS NOT NULL
          AND (
            (pc.expires_at > $2::timestamptz AND pc.expires_at <= ($2::timestamptz + ($3::bigint * interval '1 millisecond')))
            OR
            (pc.expires_at <= $2::timestamptz AND pc.expires_at >= ($2::timestamptz - ($4::bigint * interval '1 millisecond')))
          )
          AND NOT EXISTS (
            SELECT 1 FROM principal_credentials pc2
             WHERE pc2.principal_id = pc.principal_id
               AND pc2.transport = pc.transport
               AND pc2.id <> pc.id
               AND pc2.revoked_at IS NULL
               AND pc2.grace_until IS NULL
               AND pc2.credential_type NOT IN ('password', 'obo_token')
               AND (
                 pc2.expires_at IS NULL
                 OR pc2.expires_at > ($2::timestamptz + ($3::bigint * interval '1 millisecond'))
               )
          )
        ORDER BY alert_since ASC, pc.id ASC`,
      params,
    );

    return res.rows.map((r) => {
      const credentialId = String(r.credential_id);
      const principalId = String(r.principal_id);
      const handle = String(r.principal_handle);
      return {
        itemKey: `credential_expiry:${credentialId}`,
        kind: 'credential_expiry',
        credentialId,
        principalId,
        principalHandle: handle,
        principalKind: r.principal_kind === 'agent' ? 'agent' : 'service',
        accountPrincipalId: r.account_principal_id ? String(r.account_principal_id) : null,
        serviceId: r.service_id ? String(r.service_id) : null,
        subjectTitle: String(r.service_name || r.principal_display_name || handle),
        transport: r.transport ? String(r.transport) : 'any',
        expiresAt: iso(r.expires_at),
        since: iso(r.alert_since),
        sinceUs: String(r.since_us),
        state: r.alert_state === 'expired' ? 'expired' : 'expiring',
      };
    });
  }

  async listConnectorStaleAlerts(
    viewer: { principalId: string; includeEstate: boolean; connectorIds?: string[] },
    now: Date = new Date(),
    q: Queryable = this.pool,
  ): Promise<ConnectorStaleAlertRow[]> {
    if (!isExpiryStaleAlertsEnabled()) return [];
    const staleMs = telemetryConnectorAlertStaleMs();
    const effectiveStaleMs = staleMs;
    const filterIds = viewer.connectorIds && viewer.connectorIds.length > 0 ? viewer.connectorIds : null;

    const params: unknown[] = [viewer.principalId, now.toISOString(), effectiveStaleMs, TELEMETRY_ALERT_PRIOR_WINDOW_DAYS, filterIds];
    const scopePredicate = viewer.includeEstate
      ? 'TRUE'
      : 'p.id IN (SELECT id FROM my_subtree)';

    const res = await q.query(
      `WITH RECURSIVE my_subtree(id) AS (
         SELECT id FROM principals WHERE id = $1::uuid
         UNION
         SELECT c.id FROM principals c JOIN my_subtree s ON c.parent_principal_id = s.id
       )
       SELECT p.id::text AS principal_id,
              p.handle AS principal_handle,
              p.display_name AS principal_display_name,
              p.parent_principal_id::text AS account_principal_id,
              s.id::text AS service_id,
              s.name AS service_name,
              COALESCE(tel.last_success_at, tel.last_activity_at) AS last_success_at,
              (tel.last_activity_at + ($3::bigint * interval '1 millisecond')) AS alert_since,
              (EXTRACT(EPOCH FROM (tel.last_activity_at + ($3::bigint * interval '1 millisecond'))) * 1000000)::bigint::text AS since_us
         FROM principals p
         LEFT JOIN services s ON s.principal_id = p.id
         CROSS JOIN LATERAL (
           SELECT
             (
               EXISTS (
                 SELECT 1 FROM session_adapter_health sah
                  WHERE sah.source_instance = p.id::text
                    AND sah.last_success_at IS NOT NULL
                    AND NOT (sah.status = 'unavailable' AND COALESCE(sah.reason_code, '') = 'COLLECTOR_NOT_CONFIGURED')
               )
               OR EXISTS (
                 SELECT 1 FROM session_events se
                  WHERE se.connector_id = p.id
                    AND se.ingested_at >= ($2::timestamptz - ($4::int * interval '1 day'))
               )
               OR EXISTS (
                 SELECT 1 FROM telemetry_frames tf
                  WHERE tf.principal_id = p.id
                    AND tf.received_at >= ($2::timestamptz - ($4::int * interval '1 day'))
               )
             ) AS has_prior,
             (
               SELECT MAX(sah.last_success_at)
                 FROM session_adapter_health sah
                WHERE sah.source_instance = p.id::text
                  AND sah.last_success_at IS NOT NULL
                  AND NOT (sah.status = 'unavailable' AND COALESCE(sah.reason_code, '') = 'COLLECTOR_NOT_CONFIGURED')
             ) AS last_success_at,
             NULLIF(
               GREATEST(
                 COALESCE((
                   SELECT MAX(GREATEST(sah.last_success_at, sah.checked_at))
                     FROM session_adapter_health sah
                    WHERE sah.source_instance = p.id::text
                      AND sah.last_success_at IS NOT NULL
                      AND NOT (sah.status = 'unavailable' AND COALESCE(sah.reason_code, '') = 'COLLECTOR_NOT_CONFIGURED')
                 ), '-infinity'::timestamptz),
                 COALESCE((SELECT MAX(se.ingested_at) FROM session_events se WHERE se.connector_id = p.id), '-infinity'::timestamptz),
                 COALESCE((SELECT MAX(tf.received_at) FROM telemetry_frames tf WHERE tf.principal_id = p.id), '-infinity'::timestamptz)
               ),
               '-infinity'::timestamptz
             ) AS last_activity_at
         ) tel
        WHERE ${scopePredicate}
          AND p.kind = 'service'
          AND p.status = 'active'
          AND p.terminated_at IS NULL
          AND p.bound_task_id IS NULL
          AND NOT p.legacy_identity
          AND p.stale_alert_muted = FALSE
          AND NOT EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = p.id)
          AND COALESCE(s.status, 'published') <> 'retired'
          AND COALESCE(s.telemetry_tier, 'presence') <> 'none'
          AND tel.has_prior = TRUE
          AND tel.last_activity_at IS NOT NULL
          AND tel.last_activity_at < ($2::timestamptz - ($3::bigint * interval '1 millisecond'))
          AND ($5::uuid[] IS NULL OR p.id = ANY($5::uuid[]))
        ORDER BY alert_since ASC, p.id ASC`,
      params,
    );

    return res.rows.map((r) => {
      const principalId = String(r.principal_id);
      const handle = String(r.principal_handle);
      return {
        itemKey: `connector_stale:${principalId}`,
        kind: 'connector_stale',
        principalId,
        principalHandle: handle,
        accountPrincipalId: r.account_principal_id ? String(r.account_principal_id) : null,
        serviceId: r.service_id ? String(r.service_id) : null,
        subjectTitle: String(r.service_name || r.principal_display_name || handle),
        lastSuccessAt: iso(r.last_success_at),
        since: iso(r.alert_since),
        sinceUs: String(r.since_us),
        state: 'stale',
      };
    });
  }

  async staleConnectorAlertMap(
    connectorIds: string[],
    now: Date = new Date(),
    q: Queryable = this.pool,
  ): Promise<Map<string, ConnectorStaleAlertRow>> {
    const out = new Map<string, ConnectorStaleAlertRow>();
    if (!isExpiryStaleAlertsEnabled() || connectorIds.length === 0) return out;
    const rows = await this.listConnectorStaleAlerts(
      { principalId: connectorIds[0], includeEstate: true, connectorIds },
      now,
      q,
    );
    for (const row of rows) {
      out.set(row.principalId.toLowerCase(), row);
    }
    return out;
  }

  /**
   * Guarded optional background sweep & ID-only webhook emitter (design §4.4, Q3).
   * Invoked under `withPgAdvisoryLock('relayhall.sweeper.credentialExpiryAlerts', ...)`
   * so multi-pod deployments never emit duplicate alert deliveries.
   */
  async evaluateBackgroundAlerts(q: Queryable = this.pool, now: Date = new Date()): Promise<StaleAlertEvalSummary> {
    if (!isExpiryStaleAlertsEnabled()) {
      return { enabled: false, credentialExpiryCount: 0, connectorStaleCount: 0, webhooksAttempted: 0, webhooksDelivered: 0 };
    }
    const zeroPrincipal = '00000000-0000-0000-0000-000000000000';
    const [credAlerts, staleAlerts] = await Promise.all([
      this.listCredentialExpiryAlerts({ principalId: zeroPrincipal, includeEstate: true }, now, q),
      this.listConnectorStaleAlerts({ principalId: zeroPrincipal, includeEstate: true }, now, q),
    ]);

    if (!isExpiryStaleAlertWebhooksEnabled()) {
      return {
        enabled: true,
        credentialExpiryCount: credAlerts.length,
        connectorStaleCount: staleAlerts.length,
        webhooksAttempted: 0,
        webhooksDelivered: 0,
      };
    }

    const targetsRes = await q.query(
      `SELECT s.id::text AS service_id,
              s.principal_id::text AS connector_principal_id,
              p.parent_principal_id::text AS account_principal_id,
              s.delivery_endpoint,
              s.delivery_secret
         FROM services s
         JOIN principals p ON p.id = s.principal_id
        WHERE s.delivery_mode = 'webhook'
          AND s.delivery_endpoint IS NOT NULL
          AND length(s.delivery_endpoint) > 0
          AND s.delivery_secret IS NOT NULL
          AND length(s.delivery_secret) > 0
          AND s.status = 'published'
          AND s.retired_at IS NULL
          AND p.status = 'active'
          AND p.terminated_at IS NULL`,
    );

    let webhooksAttempted = 0;
    let webhooksDelivered = 0;

    const dispatchForAlert = async (
      occurrenceKey: string,
      accountPrincipalId: string | null,
      payloadObj: Record<string, unknown>,
    ) => {
      if (this.deliveredOccurrences.has(occurrenceKey)) return;
      const body = JSON.stringify(payloadObj);
      const matchingTargets = targetsRes.rows.filter(
        (t) => accountPrincipalId && String(t.account_principal_id) === accountPrincipalId,
      );
      if (matchingTargets.length === 0) {
        this.deliveredOccurrences.set(occurrenceKey, Date.now());
        return;
      }
      let anyDelivered = false;
      for (const t of matchingTargets) {
        webhooksAttempted += 1;
        const signature = crypto
          .createHmac('sha256', String(t.delivery_secret))
          .update(body)
          .digest('hex');
        const res = await deliverOutboundWithSsrfPolicy({
          url: String(t.delivery_endpoint),
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-RelayHall-Signature': `sha256=${signature}`,
            'X-RelayHall-Event': String(payloadObj.event),
          },
          body,
        }).catch(() => ({ ok: false }));
        if (res.ok) {
          webhooksDelivered += 1;
          anyDelivered = true;
        }
      }
      if (anyDelivered) {
        this.deliveredOccurrences.set(occurrenceKey, Date.now());
      }
    };

    for (const alert of credAlerts) {
      await dispatchForAlert(
        `${alert.itemKey}|${alert.state}|${alert.since}`,
        alert.accountPrincipalId,
        {
          event: alert.state === 'expired' ? 'credential.expired' : 'credential.expiring',
          objectType: 'credential',
          objectId: alert.credentialId,
          principalId: alert.principalId,
          occurredAt: alert.since,
        },
      );
    }

    for (const alert of staleAlerts) {
      await dispatchForAlert(
        `${alert.itemKey}|${alert.state}|${alert.since}`,
        alert.accountPrincipalId,
        {
          event: 'telemetry.stale',
          objectType: 'connector',
          objectId: alert.principalId,
          occurredAt: alert.since,
        },
      );
    }

    // Bound memory of local dedup cache.
    if (this.deliveredOccurrences.size > 5000) {
      const oldest = [...this.deliveredOccurrences.entries()].sort((a, b) => a[1] - b[1]).slice(0, 1000);
      for (const [k] of oldest) this.deliveredOccurrences.delete(k);
    }

    return {
      enabled: true,
      credentialExpiryCount: credAlerts.length,
      connectorStaleCount: staleAlerts.length,
      webhooksAttempted,
      webhooksDelivered,
    };
  }
}

export const connectorAlertsService = new ConnectorAlertsService();
