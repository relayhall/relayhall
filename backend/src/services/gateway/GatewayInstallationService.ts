/**
 * GatewayInstallationService — single core for `gateway_installations` (`E743(2),(3)`).
 */
import type { PoolClient } from 'pg';
import { pool } from '../../db/connection';
import { scopesForRole } from '../../utils/identityScopes';
import { ROOT_SCOPE } from '../../utils/scopeMap';
import { auditService, type AuditActor } from '../AuditService';
import { gatewayOboService } from './GatewayOboService';
import {
  GATEWAY_VERIFICATION_MODES,
  GatewayError,
  type GatewayVerificationMode,
  PROVIDER_PATTERN,
  UUID_PATTERN,
  assertVerificationModeAllowed,
  normalizeVerifyConfigJson,
  redactVerifyConfigJson,
} from './GatewaySecurity';

export interface GatewayInstallationRecord {
  id: string;
  gatewayServiceId: string;
  gatewaySlug: string | null;
  gatewayName: string | null;
  gatewayPrincipalId: string | null;
  platformProvider: string;
  workspaceId: string;
  workspaceNameHint: string | null;
  verificationMode: GatewayVerificationMode;
  verifyConfigJson: Record<string, unknown>;
  boundByPrincipalId: string;
  boundAt: string;
  revokedAt: string | null;
  revokedByPrincipalId: string | null;
  revokeReason: string | null;
}

export interface WithinActOptions {
  stepUp?: { tokenId: string; method: string } | null;
  approvalId?: string | null;
  seam?: string;
}

function mapInstallation(row: any): GatewayInstallationRecord {
  return {
    id: String(row.id),
    gatewayServiceId: String(row.gateway_service_id),
    gatewaySlug: row.gateway_slug ? String(row.gateway_slug) : null,
    gatewayName: row.gateway_name ? String(row.gateway_name) : null,
    gatewayPrincipalId: row.gateway_principal_id ? String(row.gateway_principal_id) : null,
    platformProvider: String(row.platform_provider),
    workspaceId: String(row.workspace_id),
    workspaceNameHint: row.workspace_name_hint ? String(row.workspace_name_hint) : null,
    verificationMode: String(row.verification_mode) as GatewayVerificationMode,
    verifyConfigJson: redactVerifyConfigJson(row.verify_config_json),
    boundByPrincipalId: String(row.bound_by_principal_id),
    boundAt: new Date(row.bound_at).toISOString(),
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    revokedByPrincipalId: row.revoked_by_principal_id ? String(row.revoked_by_principal_id) : null,
    revokeReason: row.revoke_reason ? String(row.revoke_reason) : null,
  };
}

export async function requireRootAccountWithin(
  client: PoolClient,
  principalId: string,
): Promise<{ id: string; handle: string; role: string }> {
  if (!UUID_PATTERN.test(principalId)) {
    throw new GatewayError(403, 'ROOT_REQUIRED', 'Root authority is required');
  }
  const r = await client.query(
    `SELECT id, handle, kind, role, status, terminated_at, parent_principal_id, legacy_identity
       FROM principals WHERE id = $1 FOR SHARE`,
    [principalId],
  );
  const row = r.rows[0];
  if (
    !row
    || row.kind !== 'human'
    || row.status !== 'active'
    || row.terminated_at !== null
    || row.parent_principal_id !== null
    || row.legacy_identity
    || !scopesForRole(row.role).includes(ROOT_SCOPE)
  ) {
    throw new GatewayError(403, 'ROOT_REQUIRED',
      'Only an active root human Account may bind/revoke gateway installations or raise room clearances (E743)');
  }
  return { id: String(row.id), handle: String(row.handle), role: String(row.role) };
}

export class GatewayInstallationService {
  async listInstallations(filters: { includeRevoked?: boolean } = {}): Promise<GatewayInstallationRecord[]> {
    const where = filters.includeRevoked ? '' : 'WHERE gi.revoked_at IS NULL';
    const result = await pool.query(
      `SELECT gi.*, s.slug AS gateway_slug, s.name AS gateway_name, s.principal_id AS gateway_principal_id
         FROM gateway_installations gi
         JOIN services s ON s.id = gi.gateway_service_id
         ${where}
        ORDER BY gi.bound_at DESC`,
    );
    return result.rows.map(mapInstallation);
  }

  async listGatewayServices(): Promise<Array<{ id: string; slug: string; name: string; status: string; principalId: string | null }>> {
    const result = await pool.query(
      `SELECT id, slug, name, status, principal_id
         FROM services WHERE kind = 'gateway' AND status <> 'retired' ORDER BY name ASC`,
    );
    return result.rows.map((r) => ({
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      status: String(r.status),
      principalId: r.principal_id ? String(r.principal_id) : null,
    }));
  }

  async getInstallationById(id: string): Promise<GatewayInstallationRecord | null> {
    if (!UUID_PATTERN.test(id)) return null;
    const result = await pool.query(
      `SELECT gi.*, s.slug AS gateway_slug, s.name AS gateway_name, s.principal_id AS gateway_principal_id
         FROM gateway_installations gi
         JOIN services s ON s.id = gi.gateway_service_id
        WHERE gi.id = $1`,
      [id],
    );
    return result.rows[0] ? mapInstallation(result.rows[0]) : null;
  }

  async bindInstallationWithin(
    client: PoolClient,
    input: {
      gatewayServiceId: unknown;
      platformProvider: unknown;
      workspaceId: unknown;
      workspaceNameHint?: unknown;
      verificationMode?: unknown;
      verifyConfigJson?: unknown;
    },
    actorPrincipalId: string,
    auditActor: AuditActor,
    within: WithinActOptions = {},
  ): Promise<GatewayInstallationRecord> {
    await requireRootAccountWithin(client, actorPrincipalId);

    const gatewayServiceId = typeof input.gatewayServiceId === 'string' ? input.gatewayServiceId.trim().toLowerCase() : '';
    if (!UUID_PATTERN.test(gatewayServiceId)) {
      throw new GatewayError(422, 'INVALID_GATEWAY_SERVICE', 'gatewayServiceId must be a valid Service UUID');
    }
    const platformProvider = typeof input.platformProvider === 'string' ? input.platformProvider.trim().toLowerCase() : '';
    if (!PROVIDER_PATTERN.test(platformProvider)) {
      throw new GatewayError(422, 'INVALID_PROVIDER', 'platformProvider must match ^[a-z0-9][a-z0-9_-]{1,62}$');
    }
    const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : '';
    if (!workspaceId || workspaceId.length > 255) {
      throw new GatewayError(422, 'INVALID_WORKSPACE_ID', 'workspaceId must be a non-empty string up to 255 chars');
    }
    const workspaceNameHint = typeof input.workspaceNameHint === 'string' && input.workspaceNameHint.trim()
      ? input.workspaceNameHint.trim().slice(0, 255)
      : null;
    const mode = input.verificationMode === undefined ? 'gateway_attested' : String(input.verificationMode);
    if (!(GATEWAY_VERIFICATION_MODES as readonly string[]).includes(mode)) {
      throw new GatewayError(422, 'INVALID_VERIFICATION_MODE',
        `verificationMode must be one of: ${GATEWAY_VERIFICATION_MODES.join(', ')}`);
    }
    assertVerificationModeAllowed(mode as GatewayVerificationMode);
    const verifyConfigJson = normalizeVerifyConfigJson(input.verifyConfigJson);

    const svcRes = await client.query(
      'SELECT id, slug, name, kind, status, retired_at, principal_id FROM services WHERE id = $1 FOR SHARE',
      [gatewayServiceId],
    );
    const svc = svcRes.rows[0];
    if (!svc) throw new GatewayError(404, 'SERVICE_NOT_FOUND', 'Gateway service not found');
    if (svc.kind !== 'gateway') {
      throw new GatewayError(422, 'NOT_A_GATEWAY_SERVICE', 'Only services of kind=gateway may bind messaging installations');
    }
    if (svc.status !== 'published' || svc.retired_at !== null) {
      throw new GatewayError(409, 'GATEWAY_SERVICE_NOT_ACTIVE', 'Gateway service must be published and not retired');
    }

    const existing = await client.query(
      `SELECT id FROM gateway_installations
        WHERE platform_provider = $1 AND workspace_id = $2 AND revoked_at IS NULL FOR UPDATE`,
      [platformProvider, workspaceId],
    );
    if (existing.rows.length > 0) {
      throw new GatewayError(409, 'GATEWAY_INSTALLATION_ALREADY_BOUND',
        'An active installation already exists for this provider workspace');
    }

    const inserted = await client.query(
      `INSERT INTO gateway_installations (
         gateway_service_id, platform_provider, workspace_id, workspace_name_hint,
         verification_mode, verify_config_json, bound_by_principal_id
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) RETURNING *`,
      [gatewayServiceId, platformProvider, workspaceId, workspaceNameHint, mode, JSON.stringify(verifyConfigJson), actorPrincipalId],
    );

    const record = mapInstallation({
      ...inserted.rows[0],
      gateway_slug: svc.slug,
      gateway_name: svc.name,
      gateway_principal_id: svc.principal_id,
    });

    await auditService.record({
      action: 'gateway.installation.bind',
      actor: auditActor,
      resourceType: 'gateway_installation',
      resourceId: record.id,
      metadata: {
        gatewayServiceId,
        gatewaySlug: svc.slug,
        platformProvider,
        workspaceId,
        verificationMode: mode,
        seam: within.seam ?? 'direct',
        ...(within.stepUp ? { stepUpTokenId: within.stepUp.tokenId, stepUpMethod: within.stepUp.method } : {}),
        ...(within.approvalId ? { approvalId: within.approvalId } : {}),
      },
    }, client);

    return record;
  }

  async revokeInstallationWithin(
    client: PoolClient,
    installationId: string,
    reason: unknown,
    actorPrincipalId: string,
    auditActor: AuditActor,
    within: WithinActOptions = {},
  ): Promise<GatewayInstallationRecord> {
    await requireRootAccountWithin(client, actorPrincipalId);
    if (!UUID_PATTERN.test(installationId)) {
      throw new GatewayError(400, 'INVALID_ID', 'installationId must be a valid UUID');
    }
    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : 'revoked by root';

    const locked = await client.query(
      `SELECT gi.*, s.slug AS gateway_slug, s.name AS gateway_name, s.principal_id AS gateway_principal_id
         FROM gateway_installations gi
         JOIN services s ON s.id = gi.gateway_service_id
        WHERE gi.id = $1 FOR UPDATE OF gi`,
      [installationId],
    );
    const current = locked.rows[0];
    if (!current || current.revoked_at !== null) {
      throw new GatewayError(404, 'GATEWAY_INSTALLATION_NOT_FOUND', 'Active gateway installation not found');
    }

    const revokedCount = await gatewayOboService.revokeActiveOboByInstallationWithin(
      client, installationId, `installation revoked: ${cleanReason}`,
    );

    const updated = await client.query(
      `UPDATE gateway_installations
          SET revoked_at = NOW(), revoked_by_principal_id = $2, revoke_reason = $3, updated_at = NOW()
        WHERE id = $1 RETURNING *`,
      [installationId, actorPrincipalId, cleanReason],
    );

    const record = mapInstallation({
      ...updated.rows[0],
      gateway_slug: current.gateway_slug,
      gateway_name: current.gateway_name,
      gateway_principal_id: current.gateway_principal_id,
    });

    await auditService.record({
      action: 'gateway.installation.revoke',
      actor: auditActor,
      resourceType: 'gateway_installation',
      resourceId: installationId,
      metadata: {
        gatewayServiceId: record.gatewayServiceId,
        platformProvider: record.platformProvider,
        workspaceId: record.workspaceId,
        reason: cleanReason,
        revokedOboCount: revokedCount,
        seam: within.seam ?? 'direct',
        ...(within.stepUp ? { stepUpTokenId: within.stepUp.tokenId, stepUpMethod: within.stepUp.method } : {}),
        ...(within.approvalId ? { approvalId: within.approvalId } : {}),
      },
    }, client);

    return record;
  }
}

export const gatewayInstallationService = new GatewayInstallationService();
