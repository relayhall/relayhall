import type { Pool } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { activeConnectorAccountSql } from './ConnectorAccountScope';
import type { UsageQuotaSnapshot } from '../types/UsageQuota';
export class UsageQuotaService {
  constructor(private readonly db: Pool = defaultPool) {}
  /**
   * ONE client transaction (Budgets design 3.3, slice H2; F15 Slice A's
   * writer). The snapshot upsert is unchanged; on outcome `accepted` each
   * window of a `reported` snapshot is appended to the observation history
   * (ON CONFLICT DO NOTHING, so a re-posted unchanged snapshot adds nothing),
   * before COMMIT. The core computes nothing from it: the history is read.
   */
  async store(accountId: string, connectorId: string, snapshot: UsageQuotaSnapshot): Promise<'accepted'|'duplicate'|'older'|'conflict'> {
    const args = [accountId,connectorId,snapshot.provider,snapshot.providerAccountId,snapshot.observedAt,JSON.stringify(snapshot)];
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `INSERT INTO usage_quota_snapshots(account_id,connector_id,provider,provider_account_id,observed_at,snapshot)
         VALUES($1,$2,$3,$4,$5,$6::jsonb)
         ON CONFLICT(account_id,connector_id,provider,provider_account_id) DO UPDATE
         SET observed_at=EXCLUDED.observed_at,snapshot=EXCLUDED.snapshot,received_at=NOW()
         WHERE usage_quota_snapshots.observed_at < EXCLUDED.observed_at
         OR (usage_quota_snapshots.observed_at = EXCLUDED.observed_at
           AND (usage_quota_snapshots.snapshot - 'checkedAt' - 'errorCode') = (EXCLUDED.snapshot - 'checkedAt' - 'errorCode')
           AND (usage_quota_snapshots.snapshot->>'checkedAt')::timestamptz < (EXCLUDED.snapshot->>'checkedAt')::timestamptz)
         RETURNING observed_at`, args);
      let outcome: 'accepted'|'duplicate'|'older'|'conflict';
      if (result.rowCount) {
        if (snapshot.status === 'reported') {
          for (const window of snapshot.windows) {
            await client.query(
              `INSERT INTO usage_quota_observations
                 (account_id, connector_id, provider, provider_account_id, window_id, used, "limit", unit, duration_minutes, resets_at, observed_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
               ON CONFLICT (connector_id, provider, provider_account_id, window_id, observed_at) DO NOTHING`,
              [accountId, connectorId, snapshot.provider, snapshot.providerAccountId, window.id, window.used, window.limit,
                window.unit, window.durationMinutes ?? null, window.resetsAt ?? null, snapshot.observedAt]);
          }
        }
        outcome = 'accepted';
      } else {
        const current = await client.query(
          `SELECT observed_at, snapshot = $5::jsonb AS equal FROM usage_quota_snapshots
           WHERE account_id=$1 AND connector_id=$2 AND provider=$3 AND provider_account_id=$4`,
           [accountId,connectorId,snapshot.provider,snapshot.providerAccountId,JSON.stringify(snapshot)]);
        const row = current.rows[0];
        outcome = !row ? 'conflict'
          : new Date(row.observed_at).getTime() > Date.parse(snapshot.observedAt) ? 'older'
            : row.equal ? 'duplicate' : 'conflict';
      }
      await client.query('COMMIT');
      return outcome;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
  async read(accountId: string) {
    const result = await this.db.query(
      `SELECT q.connector_id,q.snapshot,q.observed_at FROM usage_quota_snapshots q
       WHERE q.account_id=$1 AND q.snapshot->>'status' <> 'removed' AND ${activeConnectorAccountSql('q.connector_id','$1')}
       ORDER BY q.observed_at DESC,q.connector_id,q.provider,q.provider_account_id LIMIT 201`, [accountId]);
    return {schemaVersion:'rh.usage-quota/1',truncated:result.rows.length > 200,
      accounts:result.rows.slice(0,200).map(r => ({connectorId:r.connector_id,...r.snapshot,
        stale:Date.now()-new Date(r.observed_at).getTime()>900000}))};
  }
  async readAuthorizedConnectors(accountId: string) {
    const result = await this.db.query(
      `SELECT c.id::text AS connector_id,
              c.handle,
              c.display_name,
              s.slug AS service_slug,
              s.name AS service_name,
              MAX(q.observed_at) AS last_observed_at,
              COUNT(q.*) FILTER (WHERE q.snapshot->>'status' <> 'removed')::int AS quota_account_count,
              ARRAY_REMOVE(ARRAY_AGG(DISTINCT q.snapshot->>'sourceProduct') FILTER (WHERE q.snapshot->>'status' <> 'removed'), NULL) AS source_products
         FROM principals c
         LEFT JOIN services s ON s.principal_id = c.id
         LEFT JOIN usage_quota_snapshots q ON q.connector_id = c.id AND q.account_id = $1::uuid
        WHERE c.parent_principal_id = $1::uuid
          AND c.kind = 'service'
          AND c.status = 'active'
          AND ${activeConnectorAccountSql('c.id', '$1::uuid')}
          AND NOT EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = c.id)
        GROUP BY c.id, c.handle, c.display_name, s.slug, s.name
        ORDER BY COALESCE(s.name, c.display_name, c.handle), c.id
        LIMIT 200`,
      [accountId],
    );
    return result.rows.map((r: any) => ({
      connectorId: String(r.connector_id),
      handle: String(r.handle),
      displayName: r.display_name ? String(r.display_name) : null,
      serviceSlug: r.service_slug ? String(r.service_slug) : null,
      serviceName: r.service_name ? String(r.service_name) : null,
      sourceProducts: Array.isArray(r.source_products) ? r.source_products.map(String) : [],
      quotaAccountCount: Number(r.quota_account_count ?? 0),
      lastObservedAt: r.last_observed_at ? new Date(r.last_observed_at).toISOString() : null,
    }));
  }
}
export const usageQuotaService = new UsageQuotaService();
