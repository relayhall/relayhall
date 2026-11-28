/**
 * GatewayVenueService — single core for `gateway_venue_bindings` (`E743(2),(3)`).
 */
import type { PoolClient } from 'pg';
import { pool } from '../../db/connection';
import { auditService, type AuditActor } from '../AuditService';
import { requireRootAccountWithin, type WithinActOptions } from './GatewayInstallationService';
import { gatewayOboService } from './GatewayOboService';
import {
  GATEWAY_VENUE_KINDS,
  GATEWAY_WORK_PLANE_SCOPES,
  GatewayError,
  type GatewayVenueKind,
  type GatewayWorkPlaneScope,
  UUID_PATTERN,
  normalizeProjectFilterIds,
  normalizeVenueClearanceScopes,
} from './GatewaySecurity';

export interface GatewayVenueRecord {
  id: string;
  installationId: string;
  platformProvider: string;
  workspaceId: string;
  venueKind: GatewayVenueKind;
  venueExternalId: string;
  parentVenueExternalId: string | null;
  venueNameHint: string | null;
  clearanceScopes: GatewayWorkPlaneScope[];
  projectFilterIds: string[] | null;
  inheritToThreads: boolean;
  clearanceEpoch: number;
  boundByPrincipalId: string;
  boundAt: string;
  revokedAt: string | null;
  revokedByPrincipalId: string | null;
  revokeReason: string | null;
}

function mapVenue(row: any): GatewayVenueRecord {
  return {
    id: String(row.id),
    installationId: String(row.installation_id),
    platformProvider: String(row.platform_provider),
    workspaceId: String(row.workspace_id),
    venueKind: String(row.venue_kind) as GatewayVenueKind,
    venueExternalId: String(row.venue_external_id),
    parentVenueExternalId: row.parent_venue_external_id ? String(row.parent_venue_external_id) : null,
    venueNameHint: row.venue_name_hint ? String(row.venue_name_hint) : null,
    clearanceScopes: Array.isArray(row.clearance_scopes) ? row.clearance_scopes.map(String) as GatewayWorkPlaneScope[] : [],
    projectFilterIds: row.project_filter_ids ? row.project_filter_ids.map((v: any) => String(v).toLowerCase()) : null,
    inheritToThreads: Boolean(row.inherit_to_threads),
    clearanceEpoch: Number(row.clearance_epoch),
    boundByPrincipalId: String(row.bound_by_principal_id),
    boundAt: new Date(row.bound_at).toISOString(),
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    revokedByPrincipalId: row.revoked_by_principal_id ? String(row.revoked_by_principal_id) : null,
    revokeReason: row.revoke_reason ? String(row.revoke_reason) : null,
  };
}

async function assertProjectsExist(client: PoolClient, projectFilterIds: string[] | null): Promise<void> {
  if (!projectFilterIds || projectFilterIds.length === 0) return;
  const r = await client.query('SELECT id FROM projects WHERE id = ANY($1::uuid[])', [projectFilterIds]);
  if (r.rows.length !== projectFilterIds.length) {
    throw new GatewayError(422, 'PROJECT_NOT_FOUND', 'One or more projectFilterIds do not exist');
  }
}

export class GatewayVenueService {
  async listVenues(filters: { installationId?: string; includeRevoked?: boolean } = {}): Promise<GatewayVenueRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (!filters.includeRevoked) clauses.push('revoked_at IS NULL');
    if (filters.installationId) {
      if (!UUID_PATTERN.test(filters.installationId)) {
        throw new GatewayError(400, 'INVALID_ID', 'installationId must be a valid UUID');
      }
      params.push(filters.installationId);
      clauses.push(`installation_id = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const result = await pool.query(`SELECT * FROM gateway_venue_bindings ${where} ORDER BY bound_at DESC`, params);
    return result.rows.map(mapVenue);
  }

  async getVenueById(id: string): Promise<GatewayVenueRecord | null> {
    if (!UUID_PATTERN.test(id)) return null;
    const result = await pool.query('SELECT * FROM gateway_venue_bindings WHERE id = $1', [id]);
    return result.rows[0] ? mapVenue(result.rows[0]) : null;
  }

  async raiseVenueClearanceWithin(
    client: PoolClient,
    input: {
      venueBindingId?: unknown;
      installationId?: unknown;
      venueKind?: unknown;
      venueExternalId?: unknown;
      parentVenueExternalId?: unknown;
      venueNameHint?: unknown;
      clearanceScopes?: unknown;
      projectFilterIds?: unknown;
      inheritToThreads?: unknown;
      reason?: unknown;
    },
    actorPrincipalId: string,
    auditActor: AuditActor,
    within: WithinActOptions = {},
  ): Promise<GatewayVenueRecord> {
    await requireRootAccountWithin(client, actorPrincipalId);

    if (input.inheritToThreads !== undefined && typeof input.inheritToThreads !== 'boolean') {
      throw new GatewayError(422, 'INVALID_VALUE', 'inheritToThreads must be boolean');
    }
    const venueNameHint = typeof input.venueNameHint === 'string' && input.venueNameHint.trim()
      ? input.venueNameHint.trim().slice(0, 255)
      : null;
    const parentVenueExternalId = typeof input.parentVenueExternalId === 'string' && input.parentVenueExternalId.trim()
      ? input.parentVenueExternalId.trim().slice(0, 255)
      : null;

    if (typeof input.venueBindingId === 'string' && input.venueBindingId.trim()) {
      const bindingId = input.venueBindingId.trim().toLowerCase();
      if (!UUID_PATTERN.test(bindingId)) {
        throw new GatewayError(400, 'INVALID_ID', 'venueBindingId must be a valid UUID');
      }
      const locked = await client.query(
        'SELECT * FROM gateway_venue_bindings WHERE id = $1 AND revoked_at IS NULL FOR UPDATE',
        [bindingId],
      );
      const current = locked.rows[0];
      if (!current) throw new GatewayError(404, 'GATEWAY_VENUE_NOT_FOUND', 'Active gateway venue binding not found');

      // Preserve existing restrictions when omitted (`B2`).
      const clearanceScopes = input.clearanceScopes !== undefined
        ? normalizeVenueClearanceScopes(input.clearanceScopes)
        : (Array.isArray(current.clearance_scopes) ? current.clearance_scopes.map(String) as GatewayWorkPlaneScope[] : []);
      const projectFilterIds = input.projectFilterIds !== undefined
        ? normalizeProjectFilterIds(input.projectFilterIds)
        : (Array.isArray(current.project_filter_ids) ? current.project_filter_ids.map((v: any) => String(v).toLowerCase()) : null);
      await assertProjectsExist(client, projectFilterIds);
      const inheritToThreads = input.inheritToThreads !== undefined ? input.inheritToThreads : Boolean(current.inherit_to_threads);

      await gatewayOboService.revokeActiveOboByVenueWithin(client, {
        venueBindingId: bindingId,
        platformProvider: String(current.platform_provider),
        workspaceId: String(current.workspace_id),
        venueExternalId: String(current.venue_external_id),
      }, 'venue clearance updated by root');

      const updated = await client.query(
        `UPDATE gateway_venue_bindings
            SET clearance_scopes = $2::text[],
                project_filter_ids = $3::uuid[],
                inherit_to_threads = $4,
                venue_name_hint = COALESCE($5, venue_name_hint),
                parent_venue_external_id = COALESCE($6, parent_venue_external_id),
                clearance_epoch = clearance_epoch + 1,
                updated_at = NOW()
          WHERE id = $1 RETURNING *`,
        [bindingId, clearanceScopes, projectFilterIds, inheritToThreads, venueNameHint, parentVenueExternalId],
      );
      const record = mapVenue(updated.rows[0]);
      await auditService.record({
        action: 'gateway.venue.override',
        actor: auditActor,
        resourceType: 'gateway_venue_binding',
        resourceId: record.id,
        metadata: {
          installationId: record.installationId,
          venueKind: record.venueKind,
          venueExternalId: record.venueExternalId,
          clearanceScopes,
          projectFilterIds,
          inheritToThreads,
          clearanceEpoch: record.clearanceEpoch,
          seam: within.seam ?? 'direct',
          ...(within.stepUp ? { stepUpTokenId: within.stepUp.tokenId, stepUpMethod: within.stepUp.method } : {}),
          ...(within.approvalId ? { approvalId: within.approvalId } : {}),
        },
      }, client);
      return record;
    }

    const clearanceScopes = normalizeVenueClearanceScopes(input.clearanceScopes ?? []);
    const projectFilterIds = normalizeProjectFilterIds(input.projectFilterIds);
    await assertProjectsExist(client, projectFilterIds);
    const inheritToThreads = input.inheritToThreads === true;

    const installationId = typeof input.installationId === 'string' ? input.installationId.trim().toLowerCase() : '';
    if (!UUID_PATTERN.test(installationId)) {
      throw new GatewayError(422, 'INVALID_INSTALLATION_ID', 'installationId must be a valid UUID');
    }
    const instRes = await client.query(
      'SELECT id, platform_provider, workspace_id, revoked_at FROM gateway_installations WHERE id = $1 FOR SHARE',
      [installationId],
    );
    const inst = instRes.rows[0];
    if (!inst || inst.revoked_at !== null) {
      throw new GatewayError(404, 'GATEWAY_INSTALLATION_NOT_FOUND', 'Active gateway installation not found');
    }
    const venueKind = typeof input.venueKind === 'string' ? input.venueKind.trim() : '';
    if (!(GATEWAY_VENUE_KINDS as readonly string[]).includes(venueKind)) {
      throw new GatewayError(422, 'INVALID_VENUE_KIND', `venueKind must be one of: ${GATEWAY_VENUE_KINDS.join(', ')}`);
    }
    const venueExternalId = typeof input.venueExternalId === 'string' ? input.venueExternalId.trim() : '';
    if (!venueExternalId || venueExternalId.length > 255) {
      throw new GatewayError(422, 'INVALID_VENUE_EXTERNAL_ID', 'venueExternalId must be a non-empty string up to 255 chars');
    }

    const dup = await client.query(
      `SELECT id FROM gateway_venue_bindings
        WHERE platform_provider = $1 AND workspace_id = $2 AND venue_kind = $3 AND venue_external_id = $4 AND revoked_at IS NULL
        FOR UPDATE`,
      [inst.platform_provider, inst.workspace_id, venueKind, venueExternalId],
    );
    if (dup.rows.length > 0) {
      throw new GatewayError(409, 'GATEWAY_VENUE_ALREADY_BOUND',
        `An active venue binding already exists for ${venueKind}:${venueExternalId}; use /:id/clearance to update it`);
    }

    const inserted = await client.query(
      `INSERT INTO gateway_venue_bindings (
         installation_id, platform_provider, workspace_id, venue_kind, venue_external_id,
         parent_venue_external_id, venue_name_hint, clearance_scopes, project_filter_ids,
         inherit_to_threads, bound_by_principal_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9::uuid[], $10, $11)
       RETURNING *`,
      [
        installationId, inst.platform_provider, inst.workspace_id, venueKind, venueExternalId,
        parentVenueExternalId, venueNameHint, clearanceScopes, projectFilterIds,
        inheritToThreads, actorPrincipalId,
      ],
    );
    const record = mapVenue(inserted.rows[0]);
    await gatewayOboService.revokeActiveOboByVenueWithin(client, {
      venueBindingId: record.id,
      platformProvider: record.platformProvider,
      workspaceId: record.workspaceId,
      venueExternalId: record.venueExternalId,
    }, 'venue binding created by root');

    await auditService.record({
      action: 'gateway.venue.bind_override',
      actor: auditActor,
      resourceType: 'gateway_venue_binding',
      resourceId: record.id,
      metadata: {
        installationId,
        venueKind,
        venueExternalId,
        clearanceScopes,
        projectFilterIds,
        inheritToThreads,
        seam: within.seam ?? 'direct',
        ...(within.stepUp ? { stepUpTokenId: within.stepUp.tokenId, stepUpMethod: within.stepUp.method } : {}),
        ...(within.approvalId ? { approvalId: within.approvalId } : {}),
      },
    }, client);

    return record;
  }

  async narrowOrRevokeVenueWithin(
    client: PoolClient,
    input: {
      venueBindingId: string;
      operation: 'narrow' | 'revoke';
      clearanceScopes?: unknown;
      projectFilterIds?: unknown;
      inheritToThreads?: unknown;
      reason?: unknown;
    },
    actorPrincipalId: string,
    auditActor: AuditActor,
    within: WithinActOptions = {},
  ): Promise<GatewayVenueRecord> {
    if (!UUID_PATTERN.test(input.venueBindingId)) {
      throw new GatewayError(400, 'INVALID_ID', 'venueBindingId must be a valid UUID');
    }
    const locked = await client.query(
      'SELECT * FROM gateway_venue_bindings WHERE id = $1 AND revoked_at IS NULL FOR UPDATE',
      [input.venueBindingId],
    );
    const row = locked.rows[0];
    if (!row) throw new GatewayError(404, 'GATEWAY_VENUE_NOT_FOUND', 'Active gateway venue binding not found');
    const current = mapVenue(row);

    if (input.operation === 'revoke') {
      const cleanReason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 500) : 'revoked';
      await gatewayOboService.revokeActiveOboByVenueWithin(client, {
        venueBindingId: current.id,
        platformProvider: current.platformProvider,
        workspaceId: current.workspaceId,
        venueExternalId: current.venueExternalId,
      }, `venue revoked: ${cleanReason}`);

      const updated = await client.query(
        `UPDATE gateway_venue_bindings
            SET revoked_at = NOW(), revoked_by_principal_id = $2, revoke_reason = $3,
                clearance_epoch = clearance_epoch + 1, updated_at = NOW()
          WHERE id = $1 RETURNING *`,
        [current.id, actorPrincipalId, cleanReason],
      );
      const record = mapVenue(updated.rows[0]);
      await auditService.record({
        action: 'gateway.venue.revoke',
        actor: auditActor,
        resourceType: 'gateway_venue_binding',
        resourceId: current.id,
        metadata: {
          installationId: current.installationId,
          venueKind: current.venueKind,
          venueExternalId: current.venueExternalId,
          reason: cleanReason,
          seam: within.seam ?? 'direct',
          ...(within.stepUp ? { stepUpTokenId: within.stepUp.tokenId, stepUpMethod: within.stepUp.method } : {}),
          ...(within.approvalId ? { approvalId: within.approvalId } : {}),
        },
      }, client);
      return record;
    }

    const nextScopes = input.clearanceScopes !== undefined
      ? normalizeVenueClearanceScopes(input.clearanceScopes)
      : [...current.clearanceScopes];
    const currentScopeSet = new Set<string>(current.clearanceScopes);
    for (const s of nextScopes) {
      if (!currentScopeSet.has(s)) {
        throw new GatewayError(403, 'VENUE_RAISE_REQUIRES_ROOT_OVERRIDE',
          `Cannot add scope '${s}' through protective narrow; raising venue clearance requires root`);
      }
    }

    let nextProjectFilterIds = current.projectFilterIds;
    if (input.projectFilterIds !== undefined) {
      const requestedProjects = normalizeProjectFilterIds(input.projectFilterIds);
      if (current.projectFilterIds !== null) {
        if (requestedProjects === null) {
          throw new GatewayError(403, 'VENUE_RAISE_REQUIRES_ROOT_OVERRIDE',
            'Cannot clear projectFilterIds through protective narrow; widening project clearance requires root');
        }
        const allowedSet = new Set(current.projectFilterIds);
        for (const pid of requestedProjects) {
          if (!allowedSet.has(pid)) {
            throw new GatewayError(403, 'VENUE_RAISE_REQUIRES_ROOT_OVERRIDE',
              `Cannot add project '${pid}' through protective narrow; widening project clearance requires root`);
          }
        }
      } else if (requestedProjects !== null) {
        await assertProjectsExist(client, requestedProjects);
      }
      nextProjectFilterIds = requestedProjects;
    }

    let nextInherit = current.inheritToThreads;
    if (input.inheritToThreads !== undefined) {
      if (typeof input.inheritToThreads !== 'boolean') {
        throw new GatewayError(422, 'INVALID_VALUE', 'inheritToThreads must be boolean');
      }
      if (!current.inheritToThreads && input.inheritToThreads) {
        throw new GatewayError(403, 'VENUE_RAISE_REQUIRES_ROOT_OVERRIDE',
          'Cannot enable inheritToThreads through protective narrow; widening requires root');
      }
      nextInherit = input.inheritToThreads;
    }

    await gatewayOboService.revokeActiveOboByVenueWithin(client, {
      venueBindingId: current.id,
      platformProvider: current.platformProvider,
      workspaceId: current.workspaceId,
      venueExternalId: current.venueExternalId,
    }, 'venue narrowed');

    const updated = await client.query(
      `UPDATE gateway_venue_bindings
          SET clearance_scopes = $2::text[],
              project_filter_ids = $3::uuid[],
              inherit_to_threads = $4,
              clearance_epoch = clearance_epoch + 1,
              updated_at = NOW()
        WHERE id = $1 RETURNING *`,
      [current.id, nextScopes, nextProjectFilterIds, nextInherit],
    );
    const record = mapVenue(updated.rows[0]);
    await auditService.record({
      action: 'gateway.venue.narrow',
      actor: auditActor,
      resourceType: 'gateway_venue_binding',
      resourceId: current.id,
      metadata: {
        installationId: current.installationId,
        previousScopes: current.clearanceScopes,
        clearanceScopes: nextScopes,
        previousProjectFilterIds: current.projectFilterIds,
        projectFilterIds: nextProjectFilterIds,
        inheritToThreads: nextInherit,
        clearanceEpoch: record.clearanceEpoch,
        seam: within.seam ?? 'direct',
        ...(within.stepUp ? { stepUpTokenId: within.stepUp.tokenId, stepUpMethod: within.stepUp.method } : {}),
        ...(within.approvalId ? { approvalId: within.approvalId } : {}),
      },
    }, client);
    return record;
  }

  async resolveEffectiveVenueClearance(
    client: PoolClient,
    input: {
      installationId: string;
      platformProvider: string;
      workspaceId: string;
      venueKind: GatewayVenueKind;
      venueExternalId: string;
      parentVenueExternalId?: string | null;
    },
  ) {
    const exact = await client.query(
      `SELECT id, clearance_scopes, project_filter_ids, clearance_epoch
         FROM gateway_venue_bindings
        WHERE installation_id = $1 AND platform_provider = $2 AND workspace_id = $3
          AND venue_kind = $4 AND venue_external_id = $5 AND revoked_at IS NULL
        LIMIT 1`,
      [input.installationId, input.platformProvider, input.workspaceId, input.venueKind, input.venueExternalId],
    );
    if (exact.rows[0]) {
      const row = exact.rows[0];
      return {
        venueBindingId: String(row.id),
        clearanceScopes: normalizeVenueClearanceScopes(row.clearance_scopes ?? []),
        projectFilterIds: row.project_filter_ids ? row.project_filter_ids.map((v: any) => String(v).toLowerCase()) : null,
        venueEpoch: Number(row.clearance_epoch),
      };
    }
    if (input.venueKind === 'thread' && input.parentVenueExternalId) {
      const parent = await client.query(
        `SELECT id, clearance_scopes, project_filter_ids, clearance_epoch
           FROM gateway_venue_bindings
          WHERE installation_id = $1 AND platform_provider = $2 AND workspace_id = $3
            AND venue_kind IN ('channel', 'room') AND venue_external_id = $4
            AND inherit_to_threads = TRUE AND revoked_at IS NULL
          LIMIT 1`,
        [input.installationId, input.platformProvider, input.workspaceId, input.parentVenueExternalId],
      );
      if (parent.rows[0]) {
        const row = parent.rows[0];
        return {
          venueBindingId: String(row.id),
          clearanceScopes: normalizeVenueClearanceScopes(row.clearance_scopes ?? []),
          projectFilterIds: row.project_filter_ids ? row.project_filter_ids.map((v: any) => String(v).toLowerCase()) : null,
          venueEpoch: Number(row.clearance_epoch),
        };
      }
    }
    if (input.venueKind === 'dm') {
      return {
        venueBindingId: null,
        clearanceScopes: [...GATEWAY_WORK_PLANE_SCOPES],
        projectFilterIds: null,
        venueEpoch: 0,
      };
    }
    return {
      venueBindingId: null,
      clearanceScopes: [] as GatewayWorkPlaneScope[],
      projectFilterIds: null,
      venueEpoch: 0,
    };
  }
}

export const gatewayVenueService = new GatewayVenueService();
