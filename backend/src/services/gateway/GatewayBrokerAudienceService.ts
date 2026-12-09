/**
 * GatewayBrokerAudienceService — root-governed allowlist of broker Services
 * and designated introspector Connectors entitled to receive & introspect
 * audience-scoped OBO tokens (F8 v1.1 §3, §5.1, 6bc12905 G-7, Q8).
 */
import type { PoolClient } from 'pg';
import { pool } from '../../db/connection';
import { auditService, type AuditActor } from '../AuditService';
import { requireRootAccountWithin, type WithinActOptions } from './GatewayInstallationService';
import { GatewayError, UUID_PATTERN } from './GatewaySecurity';

export const SUBJECT_SELECTOR_MODES = ['opaque_account_ref', 'group_intersection_only'] as const;
export type SubjectSelectorMode = (typeof SUBJECT_SELECTOR_MODES)[number];

export interface GatewayBrokerAudienceRecord {
  id: string;
  brokerServiceId: string;
  brokerSlug: string | null;
  introspectorServiceId: string;
  introspectorSlug: string | null;
  gatewayServiceId: string;
  gatewaySlug: string | null;
  installationId: string;
  relevantGroupIds: string[];
  venueSelectorMap: Record<string, unknown>;
  gatewaySelectorMap: Record<string, unknown>;
  subjectSelectorMode: SubjectSelectorMode;
  boundByPrincipalId: string;
  boundAt: string;
  revokedAt: string | null;
  revokedByPrincipalId: string | null;
  revokeReason: string | null;
}

function mapAudience(row: any): GatewayBrokerAudienceRecord {
  return {
    id: String(row.id),
    brokerServiceId: String(row.broker_service_id),
    brokerSlug: row.broker_slug ? String(row.broker_slug) : null,
    introspectorServiceId: String(row.introspector_service_id),
    introspectorSlug: row.introspector_slug ? String(row.introspector_slug) : null,
    gatewayServiceId: String(row.gateway_service_id),
    gatewaySlug: row.gateway_slug ? String(row.gateway_slug) : null,
    installationId: String(row.installation_id),
    relevantGroupIds: Array.isArray(row.relevant_group_ids)
      ? row.relevant_group_ids.map((g: unknown) => String(g).toLowerCase())
      : [],
    venueSelectorMap: row.venue_selector_map && typeof row.venue_selector_map === 'object'
      ? row.venue_selector_map as Record<string, unknown>
      : {},
    gatewaySelectorMap: row.gateway_selector_map && typeof row.gateway_selector_map === 'object'
      ? row.gateway_selector_map as Record<string, unknown>
      : {},
    subjectSelectorMode: String(row.subject_selector_mode) as SubjectSelectorMode,
    boundByPrincipalId: String(row.bound_by_principal_id),
    boundAt: new Date(row.bound_at).toISOString(),
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    revokedByPrincipalId: row.revoked_by_principal_id ? String(row.revoked_by_principal_id) : null,
    revokeReason: row.revoke_reason ? String(row.revoke_reason) : null,
  };
}

function normalizeGroupIds(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new GatewayError(422, 'INVALID_RELEVANT_GROUPS', 'relevantGroupIds must be an array of Group UUIDs');
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !UUID_PATTERN.test(item)) {
      throw new GatewayError(422, 'INVALID_RELEVANT_GROUPS', 'Every relevantGroupIds entry must be a valid UUID');
    }
    const lower = item.toLowerCase();
    if (!out.includes(lower)) out.push(lower);
  }
  return out;
}

function normalizeSelectorMap(raw: unknown, field: string): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GatewayError(422, 'INVALID_SELECTOR_MAP', `${field} must be a JSON object`);
  }
  return { ...(raw as Record<string, unknown>) };
}

export class GatewayBrokerAudienceService {
  async listAudiences(filters: { includeRevoked?: boolean } = {}): Promise<GatewayBrokerAudienceRecord[]> {
    const where = filters.includeRevoked ? '' : 'WHERE gba.revoked_at IS NULL';
    const r = await pool.query(
      `SELECT gba.*, bs.slug AS broker_slug, isvc.slug AS introspector_slug, gs.slug AS gateway_slug
         FROM gateway_broker_audiences gba
         JOIN services bs ON bs.id = gba.broker_service_id
         JOIN services isvc ON isvc.id = gba.introspector_service_id
         JOIN services gs ON gs.id = gba.gateway_service_id
         ${where}
        ORDER BY gba.bound_at DESC`,
    );
    return r.rows.map(mapAudience);
  }

  async getAudienceById(id: string): Promise<GatewayBrokerAudienceRecord | null> {
    if (!UUID_PATTERN.test(id)) return null;
    const r = await pool.query(
      `SELECT gba.*, bs.slug AS broker_slug, isvc.slug AS introspector_slug, gs.slug AS gateway_slug
         FROM gateway_broker_audiences gba
         JOIN services bs ON bs.id = gba.broker_service_id
         JOIN services isvc ON isvc.id = gba.introspector_service_id
         JOIN services gs ON gs.id = gba.gateway_service_id
        WHERE gba.id = $1`,
      [id],
    );
    return r.rows[0] ? mapAudience(r.rows[0]) : null;
  }

  async bindAudienceWithin(
    client: PoolClient,
    input: {
      brokerServiceId?: unknown;
      introspectorServiceId?: unknown;
      gatewayServiceId?: unknown;
      installationId?: unknown;
      relevantGroupIds?: unknown;
      venueSelectorMap?: unknown;
      gatewaySelectorMap?: unknown;
      subjectSelectorMode?: unknown;
    },
    actorPrincipalId: string,
    auditActor: AuditActor,
    within: WithinActOptions = {},
  ): Promise<GatewayBrokerAudienceRecord> {
    await requireRootAccountWithin(client, actorPrincipalId);

    const brokerServiceId = typeof input.brokerServiceId === 'string' ? input.brokerServiceId.trim().toLowerCase() : '';
    const introspectorServiceId = typeof input.introspectorServiceId === 'string' ? input.introspectorServiceId.trim().toLowerCase() : '';
    const gatewayServiceId = typeof input.gatewayServiceId === 'string' ? input.gatewayServiceId.trim().toLowerCase() : '';
    const installationId = typeof input.installationId === 'string' ? input.installationId.trim().toLowerCase() : '';
    if (!UUID_PATTERN.test(brokerServiceId) || !UUID_PATTERN.test(introspectorServiceId)
      || !UUID_PATTERN.test(gatewayServiceId) || !UUID_PATTERN.test(installationId)) {
      throw new GatewayError(422, 'INVALID_AUDIENCE_INPUT',
        'brokerServiceId, introspectorServiceId, gatewayServiceId, and installationId must be valid UUIDs');
    }
    if (brokerServiceId === gatewayServiceId || introspectorServiceId === gatewayServiceId) {
      throw new GatewayError(422, 'INVALID_AUDIENCE_SERVICES',
        'brokerServiceId and introspectorServiceId must differ from gatewayServiceId');
    }

    const mode = input.subjectSelectorMode === undefined
      ? 'opaque_account_ref'
      : String(input.subjectSelectorMode);
    if (!(SUBJECT_SELECTOR_MODES as readonly string[]).includes(mode)) {
      throw new GatewayError(422, 'INVALID_SUBJECT_SELECTOR_MODE',
        `subjectSelectorMode must be one of: ${SUBJECT_SELECTOR_MODES.join(', ')}`);
    }
    const relevantGroupIds = normalizeGroupIds(input.relevantGroupIds);
    const venueSelectorMap = normalizeSelectorMap(input.venueSelectorMap, 'venueSelectorMap');
    const gatewaySelectorMap = normalizeSelectorMap(input.gatewaySelectorMap, 'gatewaySelectorMap');

    const svcRes = await client.query(
      'SELECT id, slug, kind, status, retired_at FROM services WHERE id = ANY($1::uuid[]) FOR SHARE',
      [[brokerServiceId, introspectorServiceId, gatewayServiceId]],
    );
    const svcById = new Map(svcRes.rows.map((r) => [String(r.id).toLowerCase(), r]));
    const brokerSvc = svcById.get(brokerServiceId);
    const introspectorSvc = svcById.get(introspectorServiceId);
    const gatewaySvc = svcById.get(gatewayServiceId);

    if (!brokerSvc || brokerSvc.status === 'retired' || brokerSvc.retired_at !== null || brokerSvc.kind === 'gateway') {
      throw new GatewayError(422, 'INVALID_BROKER_SERVICE', 'brokerServiceId must reference an active non-gateway service');
    }
    if (!introspectorSvc || introspectorSvc.status === 'retired' || introspectorSvc.retired_at !== null
      || introspectorSvc.kind !== 'connector') {
      throw new GatewayError(422, 'INVALID_INTROSPECTOR_CONNECTOR',
        'introspectorServiceId must reference an active connector service');
    }
    if (!gatewaySvc || gatewaySvc.status === 'retired' || gatewaySvc.retired_at !== null || gatewaySvc.kind !== 'gateway') {
      throw new GatewayError(422, 'INVALID_GATEWAY_SERVICE', 'gatewayServiceId must reference an active gateway service');
    }

    const instRes = await client.query(
      'SELECT id, gateway_service_id, revoked_at FROM gateway_installations WHERE id = $1 FOR SHARE',
      [installationId],
    );
    const inst = instRes.rows[0];
    if (!inst || inst.revoked_at !== null || String(inst.gateway_service_id).toLowerCase() !== gatewayServiceId) {
      throw new GatewayError(404, 'GATEWAY_INSTALLATION_NOT_FOUND',
        'Active gateway installation belonging to gatewayServiceId not found');
    }

    if (relevantGroupIds.length > 0) {
      const grpRes = await client.query(
        "SELECT g.id FROM groups g JOIN principals p ON p.id = g.id WHERE g.id = ANY($1::uuid[]) AND p.status = 'active'",
        [relevantGroupIds],
      );
      if (grpRes.rows.length !== relevantGroupIds.length) {
        throw new GatewayError(422, 'GROUP_NOT_FOUND', 'One or more relevantGroupIds do not exist or are inactive');
      }
    }

    const existing = await client.query(
      `SELECT id FROM gateway_broker_audiences
        WHERE broker_service_id = $1 AND gateway_service_id = $2 AND installation_id = $3 AND revoked_at IS NULL
        LIMIT 1`,
      [brokerServiceId, gatewayServiceId, installationId],
    );
    if (existing.rows.length > 0) {
      throw new GatewayError(409, 'GATEWAY_AUDIENCE_ALREADY_BOUND',
        'An active broker audience entitlement already exists for this broker, gateway, and installation');
    }

    const inserted = await client.query(
      `INSERT INTO gateway_broker_audiences (
         broker_service_id, introspector_service_id, gateway_service_id, installation_id,
         relevant_group_ids, venue_selector_map, gateway_selector_map, subject_selector_mode,
         bound_by_principal_id
       ) VALUES ($1, $2, $3, $4, $5::uuid[], $6::jsonb, $7::jsonb, $8, $9)
       RETURNING *`,
      [
        brokerServiceId,
        introspectorServiceId,
        gatewayServiceId,
        installationId,
        relevantGroupIds,
        JSON.stringify(venueSelectorMap),
        JSON.stringify(gatewaySelectorMap),
        mode,
        actorPrincipalId,
      ],
    );

    const record = mapAudience({
      ...inserted.rows[0],
      broker_slug: brokerSvc.slug,
      introspector_slug: introspectorSvc.slug,
      gateway_slug: gatewaySvc.slug,
    });

    await auditService.record({
      action: 'gateway.broker_audience.bind',
      actor: auditActor,
      resourceType: 'gateway_broker_audience',
      resourceId: record.id,
      metadata: {
        brokerServiceId: record.brokerServiceId,
        introspectorServiceId: record.introspectorServiceId,
        gatewayServiceId: record.gatewayServiceId,
        installationId: record.installationId,
        relevantGroupIds: record.relevantGroupIds,
        subjectSelectorMode: record.subjectSelectorMode,
        seam: within.seam ?? 'direct',
        ...(within.stepUp ? { stepUpTokenId: within.stepUp.tokenId, stepUpMethod: within.stepUp.method } : {}),
        ...(within.approvalId ? { approvalId: within.approvalId } : {}),
      },
    }, client);

    return record;
  }

  async revokeAudienceWithin(
    client: PoolClient,
    audienceId: string,
    reason: unknown,
    actorPrincipalId: string,
    auditActor: AuditActor,
    within: WithinActOptions = {},
  ): Promise<GatewayBrokerAudienceRecord> {
    await requireRootAccountWithin(client, actorPrincipalId);
    if (!UUID_PATTERN.test(audienceId)) {
      throw new GatewayError(400, 'INVALID_ID', 'audienceId must be a valid UUID');
    }
    const locked = await client.query(
      `SELECT gba.*, bs.slug AS broker_slug, isvc.slug AS introspector_slug, gs.slug AS gateway_slug
         FROM gateway_broker_audiences gba
         JOIN services bs ON bs.id = gba.broker_service_id
         JOIN services isvc ON isvc.id = gba.introspector_service_id
         JOIN services gs ON gs.id = gba.gateway_service_id
        WHERE gba.id = $1 FOR UPDATE OF gba`,
      [audienceId],
    );
    const current = locked.rows[0];
    if (!current || current.revoked_at !== null) {
      throw new GatewayError(404, 'GATEWAY_AUDIENCE_NOT_FOUND', 'Active gateway broker audience not found');
    }
    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : 'revoked';

    const { gatewayOboService } = await import('./GatewayOboService');
    const revokedOboCount = await gatewayOboService.revokeActiveOboByBrokerAudienceWithin(
      client,
      audienceId,
      `broker audience revoked: ${cleanReason}`,
    );

    const updated = await client.query(
      `UPDATE gateway_broker_audiences
          SET revoked_at = NOW(), revoked_by_principal_id = $2, revoke_reason = $3, updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [audienceId, actorPrincipalId, cleanReason],
    );
    const record = mapAudience({
      ...updated.rows[0],
      broker_slug: current.broker_slug,
      introspector_slug: current.introspector_slug,
      gateway_slug: current.gateway_slug,
    });

    await auditService.record({
      action: 'gateway.broker_audience.revoke',
      actor: auditActor,
      resourceType: 'gateway_broker_audience',
      resourceId: audienceId,
      metadata: {
        brokerServiceId: record.brokerServiceId,
        gatewayServiceId: record.gatewayServiceId,
        installationId: record.installationId,
        reason: cleanReason,
        revokedOboCount,
        seam: within.seam ?? 'direct',
        ...(within.stepUp ? { stepUpTokenId: within.stepUp.tokenId, stepUpMethod: within.stepUp.method } : {}),
        ...(within.approvalId ? { approvalId: within.approvalId } : {}),
      },
    }, client);

    return record;
  }
}

export const gatewayBrokerAudienceService = new GatewayBrokerAudienceService();
