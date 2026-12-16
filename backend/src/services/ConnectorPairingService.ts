/**
 * ConnectorPairingService — Server-side Connector pairing reservations,
 * public exchange door, and device-confirmation policy (E1324 §3.2, §13, §14,
 * E1306, E1307; slice LC-L3).
 *
 * Security invariants:
 *   1. No token is minted or stored at reservation time. Only a per-row random
 *      salt + SHA-256 hash of the 12-char Crockford code (60 bits) is persisted.
 *   2. Marking the reservation used, re-checking creating session + Account +
 *      authority intersection (reserved ∩ current delegable), and minting the
 *      token happen in ONE database transaction (FOR UPDATE row lock).
 *   3. Every invalid, expired, cancelled, already-used, or unauthorized exchange
 *      returns the exact same uniform refusal (403 PAIRING_REFUSED).
 *      "already used by <device> at <time>" is visible only on the owner's session list.
 *   4. "Confirm each new device" is ON by default (E1306). A claiming device gets
 *      a deterministic 3-word phrase and a one-time claimSecret; the person must
 *      click Approve in their session before the exchange transaction releases
 *      the token to that claiming device.
 */
import crypto from 'crypto';
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { principalService, sha256Hex } from './PrincipalService';
import { equalHex, pairingPhraseFor } from './CliHandoffService';
import { sessionIdleMs } from './LoginSessionService';
import { delegableScopes, scopesForRole } from '../utils/identityScopes';
import { stepUpService } from './StepUpService';
import { readTelemetrySetupForConnector, type ConnectorSetupResponse } from './ConnectorClientStateService';

export const PAIRING_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const PAIRING_CODE_LENGTH = 12;
export const MAX_OPEN_CODES_PER_ACCOUNT = 3;
export const DEFAULT_CODE_TTL_MINUTES = 10;
export const MIN_CODE_TTL_MINUTES = 5;
export const MAX_CODE_TTL_MINUTES = 15;
export const CONNECTOR_PAIRING_POLICY_ACT = 'connector.pairing.policy' as const;
export const UNIFORM_PAIRING_REFUSAL_MESSAGE =
  'The pairing code is invalid, expired, cancelled, or has already been used. Check your RelayHall dashboard.';

const CROCKFORD_CANONICAL_RE = /^[0-9A-HJKMNP-TV-Z]{12}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ConnectorPairingError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ConnectorPairingError';
  }
}

export function uniformPairingRefusal(): ConnectorPairingError {
  return new ConnectorPairingError(403, 'PAIRING_REFUSED', UNIFORM_PAIRING_REFUSAL_MESSAGE);
}

/** Generate a 12-character Crockford pairing code (60 bits) formatted RH-XXXX-XXXX-XXXX. */
export function generatePairingCode(): { formatted: string; canonical: string } {
  let chars = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) {
    chars += PAIRING_CODE_ALPHABET[crypto.randomInt(PAIRING_CODE_ALPHABET.length)];
  }
  return {
    formatted: `RH-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`,
    canonical: chars,
  };
}

/** Normalize user-supplied pairing code to 12 uppercase Crockford chars, or null if malformed. */
export function normalizePairingCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32) return null;
  let compact = trimmed.replace(/[\s-]+/g, '').toUpperCase();
  if (compact.startsWith('RH') && compact.length === PAIRING_CODE_LENGTH + 2) {
    compact = compact.slice(2);
  }
  compact = compact.replace(/O/g, '0').replace(/[IL]/g, '1');
  if (!CROCKFORD_CANONICAL_RE.test(compact)) return null;
  return compact;
}

function sanitizeLabel(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLen);
}

function formatDeviceSummary(name: string | null, os: string | null, version: string | null): string {
  const host = name || 'Unknown device';
  const parts = [os, version].filter((p): p is string => Boolean(p));
  return parts.length > 0 ? `${host} (${parts.join(', ')})`.slice(0, 256) : host.slice(0, 256);
}

function isMissingRelation(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === '42P01' || code === '42703';
}

export interface PairingSettings {
  confirmNewDevice: boolean;
  codeTtlMinutes: number;
  updatedAt: string | null;
}

export interface PairingReservationSummary {
  id: string;
  connectorPrincipalId: string;
  state: 'pending' | 'awaiting_approval' | 'approved' | 'used' | 'cancelled';
  scopes: string[];
  transport: 'any' | 'mcp' | 'api';
  createdAt: string;
  expiresAt: string;
  claimedAt: string | null;
  deviceName: string | null;
  deviceOs: string | null;
  clientVersion: string | null;
  phrase: string | null;
  approvedAt: string | null;
  usedAt: string | null;
  usedByDevice: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  statusMessage: string | null;
}

export interface CreatedPairingReservation {
  id: string;
  connectorPrincipalId: string;
  code: string;
  scopes: string[];
  transport: 'any' | 'mcp' | 'api';
  ttlMinutes: number;
  expiresAt: string;
  confirmNewDevice: boolean;
}

export type PairingExchangeResult =
  | {
      status: 'confirmation_required';
      phrase: string;
      expiresAt: string;
      claimSecret?: string;
    }
  | {
      status: 'issued';
      connectorPrincipalId: string;
      connectorHandle: string;
      credentialId: string;
      keyId: string;
      token: string;
      scopes: string[];
      transport: 'any' | 'mcp' | 'api';
      telemetrySetup?: ConnectorSetupResponse['telemetrySetup'];
    };

export class ConnectorPairingService {
  async readSettings(queryable: { query: PoolClient['query'] } = pool): Promise<PairingSettings> {
    const res = await queryable.query(
      `SELECT confirm_new_device, code_ttl_minutes, updated_at
         FROM connector_pairing_settings
        WHERE id = TRUE`,
    );
    const row = res.rows[0];
    if (!row) {
      return {
        confirmNewDevice: true,
        codeTtlMinutes: DEFAULT_CODE_TTL_MINUTES,
        updatedAt: null,
      };
    }
    return {
      confirmNewDevice: Boolean(row.confirm_new_device),
      codeTtlMinutes: Number(row.code_ttl_minutes),
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    };
  }

  async updateSettings(input: {
    principalId: string;
    authMethod?: string;
    stepUpToken: unknown;
    confirmNewDevice?: unknown;
    codeTtlMinutes?: unknown;
    actor: AuditActor;
  }): Promise<PairingSettings> {
    if (typeof input.confirmNewDevice !== 'boolean' && input.codeTtlMinutes === undefined) {
      throw new ConnectorPairingError(422, 'INVALID_PAIRING_POLICY', 'Provide confirmNewDevice and/or codeTtlMinutes');
    }
    if (input.confirmNewDevice !== undefined && typeof input.confirmNewDevice !== 'boolean') {
      throw new ConnectorPairingError(422, 'INVALID_PAIRING_POLICY', 'confirmNewDevice must be a boolean');
    }
    if (input.codeTtlMinutes !== undefined) {
      const ttl = Number(input.codeTtlMinutes);
      if (!Number.isInteger(ttl) || ttl < MIN_CODE_TTL_MINUTES || ttl > MAX_CODE_TTL_MINUTES) {
        throw new ConnectorPairingError(
          422,
          'INVALID_PAIRING_POLICY',
          `codeTtlMinutes must be an integer between ${MIN_CODE_TTL_MINUTES} and ${MAX_CODE_TTL_MINUTES}`,
        );
      }
    }
    const token = typeof input.stepUpToken === 'string' ? input.stepUpToken : '';
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await stepUpService.consume(client, {
        token,
        principalId: input.principalId,
        action: CONNECTOR_PAIRING_POLICY_ACT,
        targetId: 'singleton',
        authMethod: input.authMethod,
      });
      await client.query(
        `INSERT INTO connector_pairing_settings (id, confirm_new_device, code_ttl_minutes)
         VALUES (TRUE, TRUE, 10)
         ON CONFLICT (id) DO NOTHING`,
      );
      const currentRes = await client.query(
        `SELECT confirm_new_device, code_ttl_minutes FROM connector_pairing_settings WHERE id = TRUE FOR UPDATE`,
      );
      const prev = currentRes.rows[0];
      const nextConfirm = input.confirmNewDevice !== undefined ? Boolean(input.confirmNewDevice) : Boolean(prev.confirm_new_device);
      const nextTtl = input.codeTtlMinutes !== undefined ? Number(input.codeTtlMinutes) : Number(prev.code_ttl_minutes);
      const updated = await client.query(
        `UPDATE connector_pairing_settings
            SET confirm_new_device = $1,
                code_ttl_minutes = $2,
                updated_by_principal_id = $3,
                updated_at = NOW()
          WHERE id = TRUE
        RETURNING confirm_new_device, code_ttl_minutes, updated_at`,
        [nextConfirm, nextTtl, input.principalId],
      );
      await auditService.record(
        {
          action: 'connector.pairing.policy_updated',
          actor: input.actor,
          outcome: 'success',
          resourceType: 'connector_pairing_settings',
          resourceId: 'singleton',
          metadata: {
            confirmNewDevice: nextConfirm,
            codeTtlMinutes: nextTtl,
            previousConfirmNewDevice: Boolean(prev.confirm_new_device),
            previousCodeTtlMinutes: Number(prev.code_ttl_minutes),
          },
        },
        client,
      );
      await client.query('COMMIT');
      const row = updated.rows[0];
      return {
        confirmNewDevice: Boolean(row.confirm_new_device),
        codeTtlMinutes: Number(row.code_ttl_minutes),
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async lockOwnedConnector(
    client: PoolClient,
    accountPrincipalId: string,
    connectorId: string,
  ): Promise<{ humanRole: string | null; connectorId: string; connectorHandle: string }> {
    const humanRes = await client.query(
      `SELECT id, kind, status, role, legacy_identity, parent_principal_id
         FROM principals
        WHERE id = $1
        FOR UPDATE`,
      [accountPrincipalId],
    );
    const human = humanRes.rows[0];
    if (!human || human.kind !== 'human' || human.status !== 'active' || human.parent_principal_id || human.legacy_identity) {
      throw new ConnectorPairingError(403, 'OWNER_SESSION_REQUIRED', 'An active human Account session is required');
    }

    const connRes = await client.query(
      `SELECT id, handle, kind, status, legacy_identity, bound_task_id, parent_principal_id
         FROM principals
        WHERE id = $1
        FOR UPDATE`,
      [connectorId],
    );
    const conn = connRes.rows[0];
    if (
      !conn
      || conn.kind !== 'service'
      || conn.legacy_identity
      || conn.bound_task_id
      || String(conn.parent_principal_id ?? '').toLowerCase() !== accountPrincipalId.toLowerCase()
    ) {
      throw new ConnectorPairingError(404, 'CONNECTOR_NOT_FOUND', 'Connector not found');
    }
    if (conn.status !== 'active') {
      throw new ConnectorPairingError(409, 'CONNECTOR_DISABLED', 'Cannot pair a disabled or terminated Connector');
    }
    return {
      humanRole: (human.role as string | null) ?? null,
      connectorId: String(conn.id),
      connectorHandle: String(conn.handle),
    };
  }

  private async assertLiveSession(client: PoolClient, sessionId: string, principalId: string): Promise<void> {
    const res = await client.query(
      `SELECT id
         FROM auth_sessions
        WHERE id = $1
          AND principal_id = $2
          AND revoked_at IS NULL
          AND expires_at > clock_timestamp()
          AND last_seen_at > clock_timestamp() - ($3::double precision * interval '1 millisecond')`,
      [sessionId, principalId, sessionIdleMs()],
    );
    if (res.rows.length !== 1) {
      throw new ConnectorPairingError(403, 'OWNER_SESSION_REQUIRED', 'A live stored login session is required');
    }
  }

  async createReservation(input: {
    sessionId: string;
    accountPrincipalId: string;
    connectorId: string;
    scopes: string[];
    transport?: 'any' | 'mcp' | 'api';
    label?: string | null;
    tokenTtlSeconds?: number | null;
    actor: AuditActor;
    /**
     * Card ad038133 round 2 (B1): a write that belongs to this pairing act
     * (the Automation mark) runs INSIDE the reservation transaction, after
     * the ownership lock (`lockOwnedConnector`: only the owning Account; any
     * other Account is answered 404 CONNECTOR_NOT_FOUND) and after every
     * pairing refusal, so a refused pairing writes nothing at all.
     */
    withinOwnedConnector?: (client: PoolClient, owned: { connectorId: string }) => Promise<void>;
  }): Promise<CreatedPairingReservation> {
    if (!UUID_RE.test(input.connectorId)) {
      throw new ConnectorPairingError(400, 'INVALID_CONNECTOR_ID', 'connector id must be a full UUID');
    }
    if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
      throw new ConnectorPairingError(422, 'INVALID_PAIRING_SCOPES', 'At least one scope must be reserved');
    }
    const transport = input.transport ?? 'any';
    if (!['any', 'mcp', 'api'].includes(transport)) {
      throw new ConnectorPairingError(422, 'INVALID_TRANSPORT', "transport must be 'any', 'mcp' or 'api'");
    }
    const cleanScopes = [...new Set(input.scopes.map((s) => String(s).trim()).filter(Boolean))];
    if (cleanScopes.length === 0) {
      throw new ConnectorPairingError(422, 'INVALID_PAIRING_SCOPES', 'At least one scope must be reserved');
    }
    if (input.tokenTtlSeconds !== undefined && input.tokenTtlSeconds !== null) {
      if (!Number.isInteger(input.tokenTtlSeconds) || input.tokenTtlSeconds <= 0) {
        throw new ConnectorPairingError(422, 'INVALID_TOKEN_TTL', 'tokenTtlSeconds must be a positive integer');
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await this.assertLiveSession(client, input.sessionId, input.accountPrincipalId);
      const owned = await this.lockOwnedConnector(client, input.accountPrincipalId, input.connectorId.toLowerCase());

      // Check open code limit per Account (E1307: <= 3 open codes per Account).
      const countRes = await client.query(
        `SELECT count(*)::int AS cnt
           FROM connector_pairing_reservations
          WHERE account_principal_id = $1
            AND state IN ('pending', 'awaiting_approval', 'approved')
            AND cancelled_at IS NULL
            AND expires_at > clock_timestamp()`,
        [input.accountPrincipalId],
      );
      if (Number(countRes.rows[0]?.cnt ?? 0) >= MAX_OPEN_CODES_PER_ACCOUNT) {
        throw new ConnectorPairingError(
          409,
          'PAIRING_OPEN_LIMIT_REACHED',
          `At most ${MAX_OPEN_CODES_PER_ACCOUNT} open pairing codes per Account are allowed. Cancel an unused code first.`,
        );
      }

      // Enforce Account delegable authority & Connector credential policy before issuing a reservation.
      const delegable = new Set<string>(delegableScopes(scopesForRole(owned.humanRole)));
      const disallowed = cleanScopes.filter((s) => !delegable.has(s));
      if (disallowed.length > 0) {
        throw new ConnectorPairingError(
          403,
          'PAIRING_EXCEEDS_AUTHORITY',
          `Requested scopes exceed what your Account may delegate: ${disallowed.join(', ')}`,
        );
      }
      await principalService.assertCredentialPolicy(
        { principalId: owned.connectorId, scopes: cleanScopes, transport },
        input.actor,
        client,
      );
      if (input.withinOwnedConnector) {
        await input.withinOwnedConnector(client, { connectorId: owned.connectorId });
      }

      const settings = await this.readSettings(client);
      const { formatted, canonical } = generatePairingCode();
      const salt = crypto.randomBytes(16).toString('hex');
      const codeHash = sha256Hex(`${salt}:${canonical}`);
      const label = sanitizeLabel(input.label, 128);

      const inserted = await client.query(
        `INSERT INTO connector_pairing_reservations (
           connector_principal_id, account_principal_id, session_id,
           code_salt, code_hash, reserved_scopes, token_ttl_seconds,
           transport, credential_label, state, expires_at
         )
         VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9, 'pending',
                 clock_timestamp() + ($10::int * interval '1 minute'))
         RETURNING id, expires_at`,
        [
          owned.connectorId,
          input.accountPrincipalId,
          input.sessionId,
          salt,
          codeHash,
          cleanScopes,
          input.tokenTtlSeconds ?? null,
          transport,
          label,
          settings.codeTtlMinutes,
        ],
      );
      const row = inserted.rows[0];
      const reservationId = String(row.id);
      const expiresAt = new Date(row.expires_at).toISOString();

      await auditService.record(
        {
          action: 'connector.pairing.reserved',
          actor: input.actor,
          outcome: 'success',
          resourceType: 'connector_pairing_reservation',
          resourceId: reservationId,
          metadata: {
            connectorPrincipalId: owned.connectorId,
            scopes: cleanScopes,
            transport,
            ttlMinutes: settings.codeTtlMinutes,
            expiresAt,
            confirmNewDevice: settings.confirmNewDevice,
          },
        },
        client,
      );
      await client.query('COMMIT');
      return {
        id: reservationId,
        connectorPrincipalId: owned.connectorId,
        code: formatted,
        scopes: cleanScopes,
        transport,
        ttlMinutes: settings.codeTtlMinutes,
        expiresAt,
        confirmNewDevice: settings.confirmNewDevice,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async listReservations(accountPrincipalId: string, connectorId: string): Promise<{
    policy: PairingSettings;
    reservations: PairingReservationSummary[];
  }> {
    if (!UUID_RE.test(connectorId)) {
      throw new ConnectorPairingError(400, 'INVALID_CONNECTOR_ID', 'connector id must be a full UUID');
    }
    const client = await pool.connect();
    try {
      await this.lockOwnedConnector(client, accountPrincipalId, connectorId.toLowerCase());
      const policy = await this.readSettings(client);
      const rows = await client.query(
        `SELECT id, connector_principal_id, state, reserved_scopes, transport,
                created_at, expires_at, claimed_at, claim_device_name, claim_device_os,
                claim_client_version, claim_phrase, approved_at, used_at, used_by_device,
                cancelled_at, cancel_reason
           FROM connector_pairing_reservations
          WHERE connector_principal_id = $1
            AND account_principal_id = $2
          ORDER BY created_at DESC
          LIMIT 25`,
        [connectorId.toLowerCase(), accountPrincipalId],
      );
      const now = Date.now();
      const reservations = rows.rows.map((r) => this.mapReservationSummary(r, now));
      return { policy, reservations };
    } finally {
      client.release();
    }
  }

  private mapReservationSummary(r: Record<string, unknown>, now: number): PairingReservationSummary {
    let state = String(r.state) as PairingReservationSummary['state'];
    const expiresAt = new Date(String(r.expires_at)).toISOString();
    if ((state === 'pending' || state === 'awaiting_approval' || state === 'approved') && Date.parse(expiresAt) <= now) {
      state = 'cancelled';
    }
    const usedAt = r.used_at ? new Date(String(r.used_at)).toISOString() : null;
    const usedByDevice = r.used_by_device ? String(r.used_by_device) : null;
    const statusMessage =
      state === 'used' && usedByDevice && usedAt
        ? `already used by ${usedByDevice} at ${usedAt}`
        : state === 'awaiting_approval' && r.claim_device_name
          ? `waiting for your approval from ${String(r.claim_device_name)}`
          : null;
    return {
      id: String(r.id),
      connectorPrincipalId: String(r.connector_principal_id),
      state,
      scopes: Array.isArray(r.reserved_scopes) ? r.reserved_scopes.map(String) : [],
      transport: String(r.transport) as 'any' | 'mcp' | 'api',
      createdAt: new Date(String(r.created_at)).toISOString(),
      expiresAt,
      claimedAt: r.claimed_at ? new Date(String(r.claimed_at)).toISOString() : null,
      deviceName: r.claim_device_name ? String(r.claim_device_name) : null,
      deviceOs: r.claim_device_os ? String(r.claim_device_os) : null,
      clientVersion: r.claim_client_version ? String(r.claim_client_version) : null,
      phrase: r.claim_phrase ? String(r.claim_phrase) : null,
      approvedAt: r.approved_at ? new Date(String(r.approved_at)).toISOString() : null,
      usedAt,
      usedByDevice,
      cancelledAt: r.cancelled_at ? new Date(String(r.cancelled_at)).toISOString() : null,
      cancelReason: r.cancel_reason ? String(r.cancel_reason) : null,
      statusMessage,
    };
  }

  async getReservation(accountPrincipalId: string, connectorId: string, reservationId: string): Promise<{
    policy: PairingSettings;
    reservation: PairingReservationSummary;
  }> {
    if (!UUID_RE.test(connectorId) || !UUID_RE.test(reservationId)) {
      throw new ConnectorPairingError(400, 'INVALID_RESERVATION_ID', 'connector and reservation ids must be full UUIDs');
    }
    const client = await pool.connect();
    try {
      await this.lockOwnedConnector(client, accountPrincipalId, connectorId.toLowerCase());
      const policy = await this.readSettings(client);
      const rowRes = await client.query(
        `SELECT id, connector_principal_id, state, reserved_scopes, transport,
                created_at, expires_at, claimed_at, claim_device_name, claim_device_os,
                claim_client_version, claim_phrase, approved_at, used_at, used_by_device,
                cancelled_at, cancel_reason
           FROM connector_pairing_reservations
          WHERE id = $1
            AND connector_principal_id = $2
            AND account_principal_id = $3`,
        [reservationId.toLowerCase(), connectorId.toLowerCase(), accountPrincipalId],
      );
      const row = rowRes.rows[0];
      if (!row) {
        throw new ConnectorPairingError(404, 'PAIRING_RESERVATION_NOT_FOUND', 'Pairing reservation not found');
      }
      return { policy, reservation: this.mapReservationSummary(row, Date.now()) };
    } finally {
      client.release();
    }
  }

  async approveReservation(input: {
    sessionId: string;
    accountPrincipalId: string;
    connectorId: string;
    reservationId: string;
    actor: AuditActor;
  }): Promise<{ id: string; state: 'approved'; approvedAt: string; deviceName: string | null; phrase: string | null }> {
    if (!UUID_RE.test(input.connectorId) || !UUID_RE.test(input.reservationId)) {
      throw new ConnectorPairingError(400, 'INVALID_RESERVATION_ID', 'connector and reservation ids must be full UUIDs');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await this.assertLiveSession(client, input.sessionId, input.accountPrincipalId);
      await this.lockOwnedConnector(client, input.accountPrincipalId, input.connectorId.toLowerCase());

      const res = await client.query(
        `SELECT id, state, expires_at, cancelled_at, claim_device_name, claim_phrase
           FROM connector_pairing_reservations
          WHERE id = $1
            AND connector_principal_id = $2
            AND account_principal_id = $3
          FOR UPDATE`,
        [input.reservationId.toLowerCase(), input.connectorId.toLowerCase(), input.accountPrincipalId],
      );
      const row = res.rows[0];
      if (!row) {
        throw new ConnectorPairingError(404, 'PAIRING_RESERVATION_NOT_FOUND', 'Pairing reservation not found');
      }
      if (row.cancelled_at || new Date(row.expires_at).getTime() <= Date.now()) {
        throw new ConnectorPairingError(409, 'PAIRING_NOT_ACTIVE', 'Pairing reservation is expired or cancelled');
      }
      if (row.state !== 'awaiting_approval') {
        throw new ConnectorPairingError(409, 'PAIRING_NOT_AWAITING_APPROVAL', 'No device is currently waiting for approval on this code');
      }
      const upd = await client.query(
        `UPDATE connector_pairing_reservations
            SET state = 'approved',
                approved_at = NOW(),
                approved_by_session_id = $2
          WHERE id = $1
        RETURNING approved_at`,
        [row.id, input.sessionId],
      );
      const approvedAt = new Date(upd.rows[0].approved_at).toISOString();
      await auditService.record(
        {
          action: 'connector.pairing.approved',
          actor: input.actor,
          outcome: 'success',
          resourceType: 'connector_pairing_reservation',
          resourceId: String(row.id),
          metadata: {
            connectorPrincipalId: input.connectorId.toLowerCase(),
            deviceName: row.claim_device_name ?? null,
            approvedAt,
          },
        },
        client,
      );
      await client.query('COMMIT');
      return {
        id: String(row.id),
        state: 'approved',
        approvedAt,
        deviceName: row.claim_device_name ? String(row.claim_device_name) : null,
        phrase: row.claim_phrase ? String(row.claim_phrase) : null,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async cancelReservation(input: {
    accountPrincipalId: string;
    connectorId: string;
    reservationId?: string | null;
    reason?: string;
    actor: AuditActor;
  }): Promise<{ cancelled: number }> {
    if (!UUID_RE.test(input.connectorId)) {
      throw new ConnectorPairingError(400, 'INVALID_CONNECTOR_ID', 'connector id must be a full UUID');
    }
    if (input.reservationId && !UUID_RE.test(input.reservationId)) {
      throw new ConnectorPairingError(400, 'INVALID_RESERVATION_ID', 'reservation id must be a full UUID');
    }
    const reason = sanitizeLabel(input.reason ?? 'user_cancelled', 64) ?? 'user_cancelled';
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await this.lockOwnedConnector(client, input.accountPrincipalId, input.connectorId.toLowerCase());
      const params: unknown[] = [input.connectorId.toLowerCase(), input.accountPrincipalId, reason];
      const byId = input.reservationId ? 'AND id = $4' : '';
      if (input.reservationId) params.push(input.reservationId.toLowerCase());
      const upd = await client.query(
        `UPDATE connector_pairing_reservations
            SET state = 'cancelled',
                cancelled_at = COALESCE(cancelled_at, NOW()),
                cancel_reason = $3
          WHERE connector_principal_id = $1
            AND account_principal_id = $2
            ${byId}
            AND state IN ('pending', 'awaiting_approval', 'approved')
            AND cancelled_at IS NULL
        RETURNING id`,
        params,
      );
      for (const row of upd.rows) {
        await auditService.record(
          {
            action: 'connector.pairing.cancelled',
            actor: input.actor,
            outcome: 'success',
            resourceType: 'connector_pairing_reservation',
            resourceId: String(row.id),
            metadata: { connectorPrincipalId: input.connectorId.toLowerCase(), reason },
          },
          client,
        );
      }
      await client.query('COMMIT');
      return { cancelled: upd.rowCount ?? 0 };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async exchangeCode(input: {
    code: unknown;
    claimSecret?: unknown;
    deviceName?: unknown;
    deviceOs?: unknown;
    clientVersion?: unknown;
  }): Promise<PairingExchangeResult> {
    const canonical = normalizePairingCode(input.code);
    if (!canonical) {
      throw uniformPairingRefusal();
    }
    const presentedClaimSecret = typeof input.claimSecret === 'string' && input.claimSecret.length > 0
      ? input.claimSecret
      : null;
    const deviceName = sanitizeLabel(input.deviceName, 128);
    const deviceOs = sanitizeLabel(input.deviceOs, 64);
    const clientVersion = sanitizeLabel(input.clientVersion, 64);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Find candidate open reservation matching salted SHA-256 hash in constant time.
      const candidates = await client.query(
        `SELECT id, code_salt, code_hash
           FROM connector_pairing_reservations
          WHERE state IN ('pending', 'awaiting_approval', 'approved')
            AND cancelled_at IS NULL
            AND expires_at > clock_timestamp()`,
      );
      let matchedId: string | null = null;
      for (const cand of candidates.rows) {
        const expected = sha256Hex(`${String(cand.code_salt)}:${canonical}`);
        if (equalHex(expected, String(cand.code_hash)) && matchedId === null) {
          matchedId = String(cand.id);
        }
      }
      if (!matchedId) {
        await client.query('ROLLBACK');
        throw uniformPairingRefusal();
      }

      // Serialize concurrent exchanges on this reservation row.
      const lockedRes = await client.query(
        `SELECT * FROM connector_pairing_reservations WHERE id = $1 FOR UPDATE`,
        [matchedId],
      );
      const row = lockedRes.rows[0];
      if (
        !row
        || !['pending', 'awaiting_approval', 'approved'].includes(String(row.state))
        || row.cancelled_at !== null
        || new Date(row.expires_at).getTime() <= Date.now()
      ) {
        await client.query('ROLLBACK');
        throw uniformPairingRefusal();
      }

      const cancelAndRefuse = async (reason: string): Promise<never> => {
        await client.query(
          `UPDATE connector_pairing_reservations
              SET state = 'cancelled',
                  cancelled_at = COALESCE(cancelled_at, NOW()),
                  cancel_reason = $2
            WHERE id = $1 AND state IN ('pending', 'awaiting_approval', 'approved')`,
          [row.id, reason],
        );
        await client.query('COMMIT');
        throw uniformPairingRefusal();
      };

      // 1. Re-check creating login session is still unrevoked, unexpired, and within idle window.
      const sessionRes = await client.query(
        `SELECT id
           FROM auth_sessions
          WHERE id = $1
            AND principal_id = $2
            AND revoked_at IS NULL
            AND expires_at > clock_timestamp()
            AND last_seen_at > clock_timestamp() - ($3::double precision * interval '1 millisecond')`,
        [row.session_id, row.account_principal_id, sessionIdleMs()],
      );
      if (sessionRes.rows.length !== 1) {
        return await cancelAndRefuse('session_inactive');
      }

      // 2. Re-check creating Account & Connector are still active and linked.
      const accountRes = await client.query(
        `SELECT id, handle, kind, status, role, legacy_identity, parent_principal_id
           FROM principals
          WHERE id = $1`,
        [row.account_principal_id],
      );
      const account = accountRes.rows[0];
      if (!account || account.kind !== 'human' || account.status !== 'active' || account.parent_principal_id || account.legacy_identity) {
        return await cancelAndRefuse('account_inactive');
      }

      const connectorRes = await client.query(
        `SELECT id, handle, display_name, kind, status, legacy_identity, bound_task_id, parent_principal_id
           FROM principals
          WHERE id = $1`,
        [row.connector_principal_id],
      );
      const connector = connectorRes.rows[0];
      if (
        !connector
        || connector.kind !== 'service'
        || connector.status !== 'active'
        || connector.legacy_identity
        || connector.bound_task_id
        || String(connector.parent_principal_id ?? '').toLowerCase() !== String(account.id).toLowerCase()
      ) {
        return await cancelAndRefuse('connector_inactive');
      }

      // 3. Re-compute live delegable authority intersection (reservation ∩ current delegable).
      const reservedScopes = Array.isArray(row.reserved_scopes) ? row.reserved_scopes.map(String) : [];
      const currentDelegable = new Set<string>(delegableScopes(scopesForRole((account.role as string | null) ?? null)));
      const effectiveScopes = reservedScopes.filter((s: string) => currentDelegable.has(s));
      if (effectiveScopes.length === 0) {
        return await cancelAndRefuse('authority_reduced');
      }

      const effectiveShareOsHostname = connector.share_os_hostname === undefined || connector.share_os_hostname === null ? true : Boolean(connector.share_os_hostname);
      const effectiveExchangeDeviceName = effectiveShareOsHostname ? deviceName : null;

      // 4. Enforce "Confirm each new device" policy (E1306, on by default).
      const settings = await this.readSettings(client);
      const rowState = String(row.state);

      if (settings.confirmNewDevice && rowState !== 'approved') {
        if (rowState === 'pending') {
          const phrase = pairingPhraseFor(String(row.id), `${formatDeviceSummary(effectiveExchangeDeviceName, deviceOs, clientVersion)}|${row.id}`);
          const claimSecret = crypto.randomBytes(24).toString('base64url');
          const claimSecretHash = sha256Hex(claimSecret);
          await client.query(
            `UPDATE connector_pairing_reservations
                SET state = 'awaiting_approval',
                    claimed_at = NOW(),
                    claim_device_name = $2,
                    claim_device_os = $3,
                    claim_client_version = $4,
                    claim_phrase = $5,
                    claim_secret_hash = $6
              WHERE id = $1 AND state = 'pending'`,
            [
              row.id,
              effectiveExchangeDeviceName ?? 'Unknown device',
              deviceOs,
              clientVersion,
              phrase,
              claimSecretHash,
            ],
          );
          await auditService.record(
            {
              action: 'connector.pairing.awaiting_approval',
              actor: { principalId: String(account.id), handle: String(account.handle), authMethod: 'session' },
              outcome: 'success',
              resourceType: 'connector_pairing_reservation',
              resourceId: String(row.id),
              metadata: {
                connectorPrincipalId: String(connector.id),
                deviceName: effectiveExchangeDeviceName ?? 'Unknown device',
                deviceOs,
                clientVersion,
                phrase,
              },
            },
            client,
          );
          await client.query('COMMIT');
          return {
            status: 'confirmation_required',
            phrase,
            expiresAt: new Date(row.expires_at).toISOString(),
            claimSecret,
          };
        }

        // rowState === 'awaiting_approval': require the exact claimSecret issued to the first claiming device.
        if (!presentedClaimSecret || !row.claim_secret_hash || !equalHex(sha256Hex(presentedClaimSecret), String(row.claim_secret_hash))) {
          await client.query('ROLLBACK');
          throw uniformPairingRefusal();
        }
        await client.query('COMMIT');
        return {
          status: 'confirmation_required',
          phrase: String(row.claim_phrase),
          expiresAt: new Date(row.expires_at).toISOString(),
        };
      }

      if (rowState === 'approved' || rowState === 'awaiting_approval') {
        if (!presentedClaimSecret || !row.claim_secret_hash || !equalHex(sha256Hex(presentedClaimSecret), String(row.claim_secret_hash))) {
          await client.query('ROLLBACK');
          throw uniformPairingRefusal();
        }
      }

      // 5. Mint token once and mark reservation used inside the SAME transaction.
      const resolvedDeviceName = effectiveExchangeDeviceName ?? (effectiveShareOsHostname && row.claim_device_name ? String(row.claim_device_name) : null);
      const resolvedDeviceOs = deviceOs ?? (row.claim_device_os ? String(row.claim_device_os) : null);
      const resolvedVersion = clientVersion ?? (row.claim_client_version ? String(row.claim_client_version) : null);
      const usedByDevice = formatDeviceSummary(resolvedDeviceName, resolvedDeviceOs, resolvedVersion);

      const ttlSeconds = row.token_ttl_seconds ? Number(row.token_ttl_seconds) : null;
      const expiresAt = ttlSeconds ? new Date(Date.now() + ttlSeconds * 1000) : null;
      const transport = String(row.transport || 'any') as 'any' | 'mcp' | 'api';
      const actor: AuditActor = {
        principalId: String(account.id),
        handle: String(account.handle),
        authMethod: 'session',
      };

      const issued = await principalService.issueCredential(
        {
          principalId: String(connector.id),
          scopes: effectiveScopes,
          label: (row.credential_label as string | null) ?? resolvedDeviceName ?? (connector.display_name as string | null) ?? null,
          expiresAt,
          transport,
          createdByPrincipalId: String(account.id),
          metadata: {
            pairingReservationId: String(row.id),
            pairedDevice: usedByDevice,
          },
        },
        actor,
        client,
      );

      const markRes = await client.query(
        `UPDATE connector_pairing_reservations
            SET state = 'used',
                used_at = NOW(),
                used_by_device = $2,
                issued_credential_id = $3,
                claim_device_name = COALESCE(claim_device_name, $4),
                claim_device_os = COALESCE(claim_device_os, $5),
                claim_client_version = COALESCE(claim_client_version, $6)
          WHERE id = $1
            AND state IN ('pending', 'awaiting_approval', 'approved')
            AND used_at IS NULL
        RETURNING id`,
        [row.id, usedByDevice, issued.credentialId, resolvedDeviceName, resolvedDeviceOs, resolvedVersion],
      );
      if (markRes.rowCount !== 1) {
        await client.query('ROLLBACK');
        throw uniformPairingRefusal();
      }

      await auditService.record(
        {
          action: 'connector.pairing.exchanged',
          actor,
          outcome: 'success',
          resourceType: 'connector_pairing_reservation',
          resourceId: String(row.id),
          metadata: {
            connectorPrincipalId: String(connector.id),
            credentialId: issued.credentialId,
            keyId: issued.keyId,
            scopes: effectiveScopes,
            intersectedFrom: reservedScopes.length !== effectiveScopes.length ? reservedScopes : undefined,
            usedByDevice,
          },
        },
        client,
      );

      const telemetrySetup = await readTelemetrySetupForConnector(client, String(connector.id));

      await client.query('COMMIT');
      return {
        status: 'issued',
        connectorPrincipalId: String(connector.id),
        connectorHandle: String(connector.handle),
        credentialId: issued.credentialId,
        keyId: issued.keyId,
        token: issued.fullKey,
        scopes: effectiveScopes,
        transport,
        ...(telemetrySetup ? { telemetrySetup } : {}),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}

export const connectorPairingService = new ConnectorPairingService();

/** Cancel open pairing reservations when a login session ends or is revoked (best-effort, replay-safe pre-218). */
export async function cancelOpenPairingReservationsForSession(
  sessionId: string,
  reason = 'session_revoked',
  queryable: { query: (text: string, params?: unknown[]) => Promise<unknown> } = pool,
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

/** Cancel open pairing reservations when an Account is disabled/terminated or revoked everywhere. */
export async function cancelOpenPairingReservationsForAccount(
  accountPrincipalId: string,
  reason = 'account_inactive',
  exceptSessionId?: string | null,
  queryable: { query: (text: string, params?: unknown[]) => Promise<unknown> } = pool,
): Promise<void> {
  try {
    await queryable.query(
      `UPDATE connector_pairing_reservations
          SET state = 'cancelled',
              cancelled_at = COALESCE(cancelled_at, NOW()),
              cancel_reason = $2
        WHERE account_principal_id = $1
          AND ($3::uuid IS NULL OR session_id <> $3::uuid)
          AND state IN ('pending', 'awaiting_approval', 'approved')
          AND cancelled_at IS NULL
          AND used_at IS NULL`,
      [accountPrincipalId, reason, exceptSessionId ?? null],
    );
  } catch (err) {
    if (!isMissingRelation(err)) throw err;
  }
}
