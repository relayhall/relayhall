/**
 * GatewayConfirmationService — Digest-bound Subject-Creator confirmation
 * (6bc12905 §4.4, Q9, F8 v1.1 §3, §5.1).
 *
 * Only writes matching a confirmed gateway_confirmed_operations row attribute
 * created_by_principal_id (or stream author_principal_id) to subj_p.
 * Unconfirmed gateway writes attribute creator to gatewayPrincipalId with
 * subj_p recorded in request_source_principal_id / metadata.
 */
import crypto from 'crypto';
import type { PoolClient } from 'pg';
import type { GatewayOboContext } from '../../utils/gatewayOboContext';
import { auditService } from '../AuditService';
import { GatewayError, UUID_PATTERN } from './GatewaySecurity';

export const CONFIRMED_OPERATION_KINDS = [
  'task.report.save',
  'report.create',
  'report.update',
  'task.stream.append',
] as const;

export type ConfirmedOperationKind = (typeof CONFIRMED_OPERATION_KINDS)[number];

const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const DEFAULT_CONFIRM_TTL_SECONDS = 300;
const MAX_CONFIRM_TTL_SECONDS = 900;

export function computeOperationDigest(
  operationKind: ConfirmedOperationKind,
  payload: Record<string, unknown>,
): string {
  const canonical = JSON.stringify({
    operationKind,
    ...Object.fromEntries(
      Object.entries(payload)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export class GatewayConfirmationService {
  async recordConfirmationWithin(
    client: PoolClient,
    gatewayServiceId: string,
    gatewayPrincipalId: string,
    gatewayCredentialId: string,
    input: {
      subjectAccountId?: unknown;
      venueRef?: unknown;
      operationKind?: unknown;
      operationDigest?: unknown;
      confirmedEventId?: unknown;
      ttlSeconds?: unknown;
    },
  ): Promise<{
    confirmationId: string;
    operationKind: ConfirmedOperationKind;
    operationDigest: string;
    venueRef: string;
    expiresAt: string;
  }> {
    const subjectAccountId = typeof input.subjectAccountId === 'string' ? input.subjectAccountId.trim().toLowerCase() : '';
    const venueRef = typeof input.venueRef === 'string' ? input.venueRef.trim() : '';
    const operationKind = typeof input.operationKind === 'string' ? input.operationKind.trim() : '';
    const operationDigest = typeof input.operationDigest === 'string' ? input.operationDigest.trim().toLowerCase() : '';
    const confirmedEventId = typeof input.confirmedEventId === 'string' && input.confirmedEventId.trim()
      ? input.confirmedEventId.trim().slice(0, 255)
      : null;

    if (!UUID_PATTERN.test(subjectAccountId)) {
      throw new GatewayError(422, 'INVALID_SUBJECT_ACCOUNT', 'subjectAccountId must be a valid UUID');
    }
    if (!venueRef || venueRef.length > 512) {
      throw new GatewayError(422, 'INVALID_VENUE_REF', 'venueRef is required');
    }
    if (!(CONFIRMED_OPERATION_KINDS as readonly string[]).includes(operationKind)) {
      throw new GatewayError(422, 'INVALID_OPERATION_KIND',
        `operationKind must be one of: ${CONFIRMED_OPERATION_KINDS.join(', ')}`);
    }
    if (!DIGEST_PATTERN.test(operationDigest)) {
      throw new GatewayError(422, 'INVALID_OPERATION_DIGEST', 'operationDigest must be a 64-char lowercase hex SHA-256');
    }

    const subjRes = await client.query(
      `SELECT id FROM principals
        WHERE id = $1 AND kind = 'human' AND status = 'active'
          AND terminated_at IS NULL AND parent_principal_id IS NULL AND NOT legacy_identity`,
      [subjectAccountId],
    );
    if (subjRes.rows.length === 0) {
      throw new GatewayError(404, 'GATEWAY_SUBJECT_UNAVAILABLE', 'Active human subject account not found');
    }

    const rawTtl = Number(input.ttlSeconds ?? DEFAULT_CONFIRM_TTL_SECONDS);
    const ttl = Number.isFinite(rawTtl)
      ? Math.max(30, Math.min(MAX_CONFIRM_TTL_SECONDS, Math.floor(rawTtl)))
      : DEFAULT_CONFIRM_TTL_SECONDS;

    const inserted = await client.query(
      `INSERT INTO gateway_confirmed_operations (
         gateway_service_id, subject_account_id, venue_ref, operation_kind,
         operation_digest, confirmed_event_id, confirmed_at, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW() + make_interval(secs => $7))
       RETURNING id, expires_at`,
      [gatewayServiceId, subjectAccountId, venueRef, operationKind, operationDigest, confirmedEventId, ttl],
    );
    const confirmationId = String(inserted.rows[0].id);
    const expiresAt = new Date(inserted.rows[0].expires_at).toISOString();

    await auditService.record({
      action: 'gateway.operation.confirmed',
      actor: {
        principalId: gatewayPrincipalId,
        handle: `gateway:${gatewayServiceId}`,
        authMethod: 'principal_api_key',
        credentialId: gatewayCredentialId,
      },
      resourceType: 'gateway_confirmed_operation',
      resourceId: confirmationId,
      metadata: {
        gatewayServiceId,
        subjectAccountId,
        venueRef,
        operationKind,
        operationDigest,
        confirmedEventId,
      },
    }, client);

    return {
      confirmationId,
      operationKind: operationKind as ConfirmedOperationKind,
      operationDigest,
      venueRef,
      expiresAt,
    };
  }

  async consumeMatchingConfirmation(
    client: PoolClient,
    gwCtx: GatewayOboContext,
    operationKind: ConfirmedOperationKind,
    operationDigest: string,
  ): Promise<{ confirmationId: string } | null> {
    const res = await client.query(
      `WITH candidate AS (
         SELECT id
           FROM gateway_confirmed_operations
          WHERE gateway_service_id = $1
            AND subject_account_id = $2
            AND venue_ref = $3
            AND operation_kind = $4
            AND operation_digest = $5
            AND confirmed_at IS NOT NULL
            AND consumed_at IS NULL
            AND expires_at > NOW()
          ORDER BY created_at ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
       )
       UPDATE gateway_confirmed_operations gco
          SET consumed_at = NOW()
         FROM candidate
        WHERE gco.id = candidate.id
       RETURNING gco.id`,
      [gwCtx.gatewayServiceId, gwCtx.subjectAccountId, gwCtx.venueRef, operationKind, operationDigest],
    );
    if (res.rows.length === 0) return null;
    return { confirmationId: String(res.rows[0].id) };
  }
}

export const gatewayConfirmationService = new GatewayConfirmationService();
