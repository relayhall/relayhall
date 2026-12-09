/**
 * Cycle-free SQL helpers to cancel open Connector pairing reservations when a
 * creating login session ends or an Account/Connector is disabled/terminated
 * (E1324 §3.2, slice LC-L3). Pre-218 databases ignore missing-relation 42P01.
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';

type Queryable = { query: PoolClient['query'] };

function isMissingRelation(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === '42P01' || code === '42703';
}

export async function cancelOpenPairingReservationsForSession(
  sessionId: string,
  reason = 'session_revoked',
  queryable: Queryable = pool as unknown as Queryable,
): Promise<void> {
  try {
    await queryable.query(
      `UPDATE connector_pairing_reservations
          SET state = 'cancelled',
              cancelled_at = COALESCE(cancelled_at, NOW()),
              cancel_reason = $2
        WHERE session_id = $1
          AND state IN ('pending', 'awaiting_approval', 'approved')
          AND cancelled_at IS NULL
          AND used_at IS NULL`,
      [sessionId, reason],
    );
  } catch (err) {
    if (!isMissingRelation(err)) throw err;
  }
}

export async function cancelOpenPairingReservationsForPrincipal(
  principalId: string,
  reason = 'principal_inactive',
  exceptSessionId?: string | null,
  queryable: Queryable = pool as unknown as Queryable,
): Promise<void> {
  try {
    await queryable.query(
      `UPDATE connector_pairing_reservations
          SET state = 'cancelled',
              cancelled_at = COALESCE(cancelled_at, NOW()),
              cancel_reason = $2
        WHERE (account_principal_id = $1 OR connector_principal_id = $1)
          AND ($3::uuid IS NULL OR session_id <> $3::uuid)
          AND state IN ('pending', 'awaiting_approval', 'approved')
          AND cancelled_at IS NULL
          AND used_at IS NULL`,
      [principalId, reason, exceptSessionId ?? null],
    );
  } catch (err) {
    if (!isMissingRelation(err)) throw err;
  }
}
