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

export interface GatewayVenueWatchdogRecord {
  venueBindingId: string;
  installationId: string;
  platformProvider: string;
  workspaceId: string;
  venueKind: GatewayVenueKind;
  venueExternalId: string;
  venueNameHint: string | null;
  clearanceEpoch: number;
  lastCheckedAt: string | null;
  lastAcknowledgedEpoch: number;
  surplusMemberCount: number;
  mutedReason: 'surplus_membership' | 'stale_check' | 'epoch_unacked' | null;
  overrideUntil: string | null;
  overrideByPrincipalId: string | null;
  overrideReason: string | null;
  effectiveMuted: boolean;
}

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
      await client.query(
        `UPDATE gateway_venue_watchdog_state
            SET muted_reason = CASE WHEN muted_reason IS NULL AND last_acknowledged_epoch < $2 THEN 'epoch_unacked' ELSE muted_reason END,
                updated_at = NOW()
          WHERE venue_binding_id = $1`,
        [record.id, record.clearanceEpoch],
      );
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
    await client.query(
      `UPDATE gateway_venue_watchdog_state
          SET muted_reason = CASE WHEN muted_reason IS NULL AND last_acknowledged_epoch < $2 THEN 'epoch_unacked' ELSE muted_reason END,
              updated_at = NOW()
        WHERE venue_binding_id = $1`,
      [record.id, record.clearanceEpoch],
    );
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

  async listWatchdogStates(filters: { installationId?: string } = {}): Promise<GatewayVenueWatchdogRecord[]> {
    const params: unknown[] = [];
    let extra = '';
    if (filters.installationId) {
      if (!UUID_PATTERN.test(filters.installationId)) {
        throw new GatewayError(400, 'INVALID_ID', 'installationId must be a valid UUID');
      }
      params.push(filters.installationId.toLowerCase());
      extra = ` AND gvb.installation_id = $${params.length}`;
    }
    const r = await pool.query(
      `SELECT gvb.id AS venue_binding_id, gvb.installation_id, gvb.platform_provider, gvb.workspace_id,
              gvb.venue_kind, gvb.venue_external_id, gvb.venue_name_hint, gvb.clearance_epoch,
              w.last_checked_at, w.last_acknowledged_epoch, w.surplus_member_count,
              w.muted_reason, w.override_until, w.override_by_principal_id, w.override_reason
         FROM gateway_venue_bindings gvb
         LEFT JOIN gateway_venue_watchdog_state w ON w.venue_binding_id = gvb.id
        WHERE gvb.revoked_at IS NULL${extra}
        ORDER BY gvb.bound_at DESC`,
      params,
    );
    const now = Date.now();
    return r.rows.map((row) => {
      const overrideActive = row.override_until && new Date(row.override_until).getTime() > now;
      const clearanceEpoch = Number(row.clearance_epoch);
      const lastAcked = row.last_acknowledged_epoch === null || row.last_acknowledged_epoch === undefined
        ? clearanceEpoch
        : Number(row.last_acknowledged_epoch);
      const surplus = Number(row.surplus_member_count ?? 0);
      const mutedReason = row.muted_reason ? String(row.muted_reason) as GatewayVenueWatchdogRecord['mutedReason'] : null;
      const effectiveMuted = !overrideActive && (mutedReason !== null || surplus > 0 || lastAcked < clearanceEpoch);
      return {
        venueBindingId: String(row.venue_binding_id),
        installationId: String(row.installation_id),
        platformProvider: String(row.platform_provider),
        workspaceId: String(row.workspace_id),
        venueKind: String(row.venue_kind) as GatewayVenueKind,
        venueExternalId: String(row.venue_external_id),
        venueNameHint: row.venue_name_hint ? String(row.venue_name_hint) : null,
        clearanceEpoch,
        lastCheckedAt: row.last_checked_at ? new Date(row.last_checked_at).toISOString() : null,
        lastAcknowledgedEpoch: lastAcked,
        surplusMemberCount: surplus,
        mutedReason,
        overrideUntil: row.override_until ? new Date(row.override_until).toISOString() : null,
        overrideByPrincipalId: row.override_by_principal_id ? String(row.override_by_principal_id) : null,
        overrideReason: row.override_reason ? String(row.override_reason) : null,
        effectiveMuted,
      };
    });
  }

  private async resolveGatewayOwnedVenueWithin(
    client: PoolClient,
    gatewayServiceId: string,
    input: {
      venueBindingId?: unknown;
      platformProvider?: unknown;
      workspaceId?: unknown;
      venueKind?: unknown;
      venueExternalId?: unknown;
    },
  ) {
    if (typeof input.venueBindingId === 'string' && input.venueBindingId.trim()) {
      const id = input.venueBindingId.trim().toLowerCase();
      if (!UUID_PATTERN.test(id)) throw new GatewayError(400, 'INVALID_ID', 'venueBindingId must be a valid UUID');
      const r = await client.query(
        `SELECT gvb.*, gi.gateway_service_id
           FROM gateway_venue_bindings gvb
           JOIN gateway_installations gi ON gi.id = gvb.installation_id
          WHERE gvb.id = $1 AND gvb.revoked_at IS NULL AND gi.revoked_at IS NULL
          FOR UPDATE OF gvb`,
        [id],
      );
      const row = r.rows[0];
      if (!row || String(row.gateway_service_id).toLowerCase() !== gatewayServiceId.toLowerCase()) {
        throw new GatewayError(403, 'GATEWAY_INSTALLATION_NOT_BOUND', 'Venue binding does not belong to calling gateway');
      }
      return mapVenue(row);
    }

    const platformProvider = typeof input.platformProvider === 'string' ? input.platformProvider.trim().toLowerCase() : '';
    const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : '';
    const venueKind = typeof input.venueKind === 'string' ? input.venueKind.trim() : '';
    const venueExternalId = typeof input.venueExternalId === 'string' ? input.venueExternalId.trim() : '';
    if (!platformProvider || !workspaceId || !venueKind || !venueExternalId) {
      throw new GatewayError(422, 'INVALID_VENUE', 'venueBindingId or (platformProvider, workspaceId, venueKind, venueExternalId) required');
    }
    const r = await client.query(
      `SELECT gvb.*, gi.gateway_service_id
         FROM gateway_venue_bindings gvb
         JOIN gateway_installations gi ON gi.id = gvb.installation_id
        WHERE gvb.platform_provider = $1 AND gvb.workspace_id = $2
          AND gvb.venue_kind = $3 AND gvb.venue_external_id = $4
          AND gvb.revoked_at IS NULL AND gi.revoked_at IS NULL
        FOR UPDATE OF gvb`,
      [platformProvider, workspaceId, venueKind, venueExternalId],
    );
    const row = r.rows[0];
    if (!row || String(row.gateway_service_id).toLowerCase() !== gatewayServiceId.toLowerCase()) {
      throw new GatewayError(403, 'GATEWAY_INSTALLATION_NOT_BOUND', 'Venue binding does not belong to calling gateway');
    }
    return mapVenue(row);
  }

  async reportWatchdogWithin(
    client: PoolClient,
    gatewayServiceId: string,
    auditActor: AuditActor,
    input: {
      venueBindingId?: unknown;
      platformProvider?: unknown;
      workspaceId?: unknown;
      venueKind?: unknown;
      venueExternalId?: unknown;
      surplusMemberCount?: unknown;
    },
  ): Promise<GatewayVenueWatchdogRecord> {
    const venue = await this.resolveGatewayOwnedVenueWithin(client, gatewayServiceId, input);
    const count = Number(input.surplusMemberCount);
    if (!Number.isInteger(count) || count < 0) {
      throw new GatewayError(422, 'INVALID_SURPLUS_COUNT', 'surplusMemberCount must be an integer >= 0');
    }

    const res = await client.query(
      `INSERT INTO gateway_venue_watchdog_state (
         venue_binding_id, last_checked_at, last_acknowledged_epoch, surplus_member_count, muted_reason, updated_at
       ) VALUES ($1, NOW(), $2, $3, CASE WHEN $3 > 0 THEN 'surplus_membership' ELSE NULL END, NOW())
       ON CONFLICT (venue_binding_id) DO UPDATE
         SET last_checked_at = NOW(),
             surplus_member_count = $3,
             muted_reason = CASE
               WHEN $3 > 0 THEN 'surplus_membership'
               WHEN gateway_venue_watchdog_state.muted_reason IN ('surplus_membership', 'stale_check') THEN NULL
               ELSE gateway_venue_watchdog_state.muted_reason
             END,
             updated_at = NOW()
       RETURNING *`,
      [venue.id, venue.clearanceEpoch, count],
    );

    if (count > 0) {
      await gatewayOboService.revokeActiveOboByVenueWithin(client, {
        venueBindingId: venue.id,
        platformProvider: venue.platformProvider,
        workspaceId: venue.workspaceId,
        venueExternalId: venue.venueExternalId,
      }, 'venue auto-muted due to surplus membership');
    }

    const row = res.rows[0];
    await auditService.record({
      action: 'gateway.venue.watchdog_report',
      actor: auditActor,
      resourceType: 'gateway_venue_binding',
      resourceId: venue.id,
      metadata: {
        gatewayServiceId,
        surplusMemberCount: count,
        mutedReason: row.muted_reason ?? null,
        clearanceEpoch: venue.clearanceEpoch,
      },
    }, client);

    const overrideActive = row.override_until && new Date(row.override_until).getTime() > Date.now();
    const lastAcked = Number(row.last_acknowledged_epoch);
    const mutedReason = row.muted_reason ? String(row.muted_reason) as GatewayVenueWatchdogRecord['mutedReason'] : null;
    return {
      venueBindingId: venue.id,
      installationId: venue.installationId,
      platformProvider: venue.platformProvider,
      workspaceId: venue.workspaceId,
      venueKind: venue.venueKind,
      venueExternalId: venue.venueExternalId,
      venueNameHint: venue.venueNameHint,
      clearanceEpoch: venue.clearanceEpoch,
      lastCheckedAt: new Date(row.last_checked_at).toISOString(),
      lastAcknowledgedEpoch: lastAcked,
      surplusMemberCount: Number(row.surplus_member_count),
      mutedReason,
      overrideUntil: row.override_until ? new Date(row.override_until).toISOString() : null,
      overrideByPrincipalId: row.override_by_principal_id ? String(row.override_by_principal_id) : null,
      overrideReason: row.override_reason ? String(row.override_reason) : null,
      effectiveMuted: !overrideActive && (mutedReason !== null || count > 0 || lastAcked < venue.clearanceEpoch),
    };
  }

  async ackResetWithin(
    client: PoolClient,
    gatewayServiceId: string,
    auditActor: AuditActor,
    input: {
      venueBindingId?: unknown;
      platformProvider?: unknown;
      workspaceId?: unknown;
      venueKind?: unknown;
      venueExternalId?: unknown;
      clearanceEpoch?: unknown;
    },
  ): Promise<GatewayVenueWatchdogRecord> {
    const venue = await this.resolveGatewayOwnedVenueWithin(client, gatewayServiceId, input);
    const epoch = Number(input.clearanceEpoch);
    if (!Number.isInteger(epoch) || epoch < 0) {
      throw new GatewayError(422, 'INVALID_EPOCH', 'clearanceEpoch must be an integer >= 0');
    }
    if (epoch < venue.clearanceEpoch) {
      throw new GatewayError(409, 'GATEWAY_EPOCH_STALE',
        `Acked clearanceEpoch (${epoch}) lags current venue clearanceEpoch (${venue.clearanceEpoch})`);
    }
    const res = await client.query(
      `INSERT INTO gateway_venue_watchdog_state (
         venue_binding_id, last_checked_at, last_acknowledged_epoch, surplus_member_count, muted_reason, updated_at
       ) VALUES ($1, NOW(), $2, 0, NULL, NOW())
       ON CONFLICT (venue_binding_id) DO UPDATE
         SET last_acknowledged_epoch = GREATEST(gateway_venue_watchdog_state.last_acknowledged_epoch, $2),
             muted_reason = CASE
               WHEN gateway_venue_watchdog_state.muted_reason = 'epoch_unacked' THEN NULL
               ELSE gateway_venue_watchdog_state.muted_reason
             END,
             updated_at = NOW()
       RETURNING *`,
      [venue.id, epoch],
    );
    const row = res.rows[0];
    await auditService.record({
      action: 'gateway.venue.ack_reset',
      actor: auditActor,
      resourceType: 'gateway_venue_binding',
      resourceId: venue.id,
      metadata: { gatewayServiceId, acknowledgedEpoch: epoch, venueEpoch: venue.clearanceEpoch },
    }, client);

    const overrideActive = row.override_until && new Date(row.override_until).getTime() > Date.now();
    const lastAcked = Number(row.last_acknowledged_epoch);
    const mutedReason = row.muted_reason ? String(row.muted_reason) as GatewayVenueWatchdogRecord['mutedReason'] : null;
    return {
      venueBindingId: venue.id,
      installationId: venue.installationId,
      platformProvider: venue.platformProvider,
      workspaceId: venue.workspaceId,
      venueKind: venue.venueKind,
      venueExternalId: venue.venueExternalId,
      venueNameHint: venue.venueNameHint,
      clearanceEpoch: venue.clearanceEpoch,
      lastCheckedAt: new Date(row.last_checked_at).toISOString(),
      lastAcknowledgedEpoch: lastAcked,
      surplusMemberCount: Number(row.surplus_member_count),
      mutedReason,
      overrideUntil: row.override_until ? new Date(row.override_until).toISOString() : null,
      overrideByPrincipalId: row.override_by_principal_id ? String(row.override_by_principal_id) : null,
      overrideReason: row.override_reason ? String(row.override_reason) : null,
      effectiveMuted: !overrideActive && (mutedReason !== null || Number(row.surplus_member_count) > 0 || lastAcked < venue.clearanceEpoch),
    };
  }

  async setWatchdogOverrideWithin(
    client: PoolClient,
    input: { venueBindingId?: unknown; overrideUntil?: unknown; reason?: unknown },
    actorPrincipalId: string,
    auditActor: AuditActor,
    within: WithinActOptions = {},
  ): Promise<GatewayVenueWatchdogRecord> {
    await requireRootAccountWithin(client, actorPrincipalId);
    const venueBindingId = typeof input.venueBindingId === 'string' ? input.venueBindingId.trim().toLowerCase() : '';
    if (!UUID_PATTERN.test(venueBindingId)) {
      throw new GatewayError(400, 'INVALID_ID', 'venueBindingId must be a valid UUID');
    }
    const overrideDate = typeof input.overrideUntil === 'string' || input.overrideUntil instanceof Date
      ? new Date(String(input.overrideUntil))
      : null;
    const now = Date.now();
    if (!overrideDate || !Number.isFinite(overrideDate.getTime()) || overrideDate.getTime() <= now) {
      throw new GatewayError(422, 'INVALID_OVERRIDE_UNTIL', 'overrideUntil must be a valid future ISO timestamp');
    }
    if (overrideDate.getTime() - now > 7 * 24 * 3600 * 1000) {
      throw new GatewayError(422, 'INVALID_OVERRIDE_UNTIL', 'overrideUntil cannot exceed 7 days from now');
    }
    const cleanReason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 500) : '';
    if (!cleanReason) {
      throw new GatewayError(422, 'REASON_REQUIRED', 'reason is required for watchdog override');
    }

    const locked = await client.query(
      'SELECT * FROM gateway_venue_bindings WHERE id = $1 AND revoked_at IS NULL FOR UPDATE',
      [venueBindingId],
    );
    if (!locked.rows[0]) {
      throw new GatewayError(404, 'GATEWAY_VENUE_NOT_FOUND', 'Active gateway venue binding not found');
    }

    const bumped = await client.query(
      'UPDATE gateway_venue_bindings SET clearance_epoch = clearance_epoch + 1, updated_at = NOW() WHERE id = $1 RETURNING *',
      [venueBindingId],
    );
    const venue = mapVenue(bumped.rows[0]);

    await gatewayOboService.revokeActiveOboByVenueWithin(client, {
      venueBindingId: venue.id,
      platformProvider: venue.platformProvider,
      workspaceId: venue.workspaceId,
      venueExternalId: venue.venueExternalId,
    }, `watchdog override granted: ${cleanReason}`);

    const res = await client.query(
      `INSERT INTO gateway_venue_watchdog_state (
         venue_binding_id, last_checked_at, last_acknowledged_epoch, surplus_member_count,
         muted_reason, override_until, override_by_principal_id, override_reason, updated_at
       ) VALUES ($1, NOW(), $2, 0, NULL, $3, $4, $5, NOW())
       ON CONFLICT (venue_binding_id) DO UPDATE
         SET override_until = EXCLUDED.override_until,
             override_by_principal_id = EXCLUDED.override_by_principal_id,
             override_reason = EXCLUDED.override_reason,
             last_acknowledged_epoch = GREATEST(gateway_venue_watchdog_state.last_acknowledged_epoch, $2),
             updated_at = NOW()
       RETURNING *`,
      [venueBindingId, venue.clearanceEpoch, overrideDate.toISOString(), actorPrincipalId, cleanReason],
    );
    const row = res.rows[0];
    await auditService.record({
      action: 'gateway.venue.watchdog_override',
      actor: auditActor,
      resourceType: 'gateway_venue_binding',
      resourceId: venue.id,
      metadata: {
        overrideUntil: overrideDate.toISOString(),
        reason: cleanReason,
        clearanceEpoch: venue.clearanceEpoch,
        seam: within.seam ?? 'direct',
        ...(within.stepUp ? { stepUpTokenId: within.stepUp.tokenId, stepUpMethod: within.stepUp.method } : {}),
        ...(within.approvalId ? { approvalId: within.approvalId } : {}),
      },
    }, client);

    return {
      venueBindingId: venue.id,
      installationId: venue.installationId,
      platformProvider: venue.platformProvider,
      workspaceId: venue.workspaceId,
      venueKind: venue.venueKind,
      venueExternalId: venue.venueExternalId,
      venueNameHint: venue.venueNameHint,
      clearanceEpoch: venue.clearanceEpoch,
      lastCheckedAt: new Date(row.last_checked_at).toISOString(),
      lastAcknowledgedEpoch: Number(row.last_acknowledged_epoch),
      surplusMemberCount: Number(row.surplus_member_count),
      mutedReason: row.muted_reason ? String(row.muted_reason) as GatewayVenueWatchdogRecord['mutedReason'] : null,
      overrideUntil: new Date(row.override_until).toISOString(),
      overrideByPrincipalId: String(row.override_by_principal_id),
      overrideReason: String(row.override_reason),
      effectiveMuted: false,
    };
  }
}

export const gatewayVenueService = new GatewayVenueService();
