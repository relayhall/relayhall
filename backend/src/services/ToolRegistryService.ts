/**
 * ToolRegistryService.ts — F9 Tool Registry Slice 1 (`e624356a`, `E1053`).
 *
 * Manages:
 *  - Unified Tool reads (`builtin_operation` from MCP_TOOLS + `connector_unit` from `services.kind = 'connector'`)
 *    with strict visibility intersection (`(tool:read OR tool_owner OR service:use/invoke) AND service:read AND (unrestricted OR owner/assigned/exact-grantee)`).
 *  - Per-Connector tool switch & owner (`connector_tool_settings`, defaulting to disabled on arrival and when absent via `COALESCE(cts.is_enabled, FALSE)`).
 *  - Singleton local-only Tool Managers Group (`tool_registry_settings`).
 *  - Skill-to-Tool links (`skill_tool_links`).
 *  - Unit-dispatch readiness & binding gate (`assertConnectorRunnable`), strictly for unit dispatch and NEVER blocking Connector Task claims (`E1033` Q5).
 */
import type { PoolClient } from 'pg';
import crypto from 'crypto';
import dns from 'dns/promises';
import net from 'net';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { authorizationRepository } from './AuthorizationRepository';
import { authorizationService, type AuthorizationActor } from './AuthorizationService';
import { validateDescriptor, UNIT_REF_PATTERN, type DescriptorParameter, type DescriptorTool, type DescriptorUnit, type UnitKind, type UnitRole, type UnitSchemaOrigin } from '../utils/serviceDescriptor';
import { ROOT_SCOPE, scopesSatisfy } from '../utils/scopeMap';
import { TOOL_AREAS, TOOL_AREA_INFO, isToolArea, type ToolArea } from '../utils/toolAreas';
import { getBuiltinToolHumanMetadata } from '../mcp/toolHumanMetadata';
import { outboundAddressVerdict } from '../utils/outboundAddressPolicy';
import { serviceRegistry } from './ServiceRegistry';
import { principalService } from './PrincipalService';
import { composeOnboardingPack } from '../utils/onboardingPack';
import { feedEventService } from './FeedEventService';
import { groupOwnerCondition } from '../utils/groupOwnerCondition';

export type Queryable = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUILTIN_NAME_PATTERN = /^relayhall_[a-z][a-z0-9_]{0,95}$/;

export class ToolRegistryError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ToolRegistryError';
  }
}

export interface LinkedSkillSummary {
  linkId: string;
  skillId: string;
  skillName: string;
  relationNote: string | null;
  createdAt: string;
}

export interface BuiltinToolEntry {
  origin: 'builtin_operation';
  id: string;
  name: string;
  description: string;
  area: ToolArea;
  humanTitle: string;
  humanSummary: string;
  humanLongDescription: string;
  permissionLabel: string;
  cliExample: string;
  mcpExample: string;
  audienceMode: 'everyone' | 'restricted';
  audienceAllowed: boolean;
  plane: string;
  effect: string;
  requiredScope: string | null;
  inputSchema: Record<string, unknown>;
  isEnabled: true;
  linkedSkills: LinkedSkillSummary[];
}

export interface ConnectorUnitView {
  unitRef: string;
  kind: UnitKind;
  title: string;
  summary: string | null;
  area: ToolArea;
  description: string | null;
  version: string | null;
  tags: string[];
  roles: UnitRole[];
  inputs: DescriptorParameter[];
  schemaOrigin: UnitSchemaOrigin;
  cliExample: string;
  mcpExample: string;
  linkedSkills: LinkedSkillSummary[];
}

export interface LegacyListedToolView {
  name: string;
  description: string | null;
  status: 'listed_not_runnable';
}

export interface ToolAudienceSubjectEntry {
  subjectType: 'account' | 'group';
  subjectId: string;
  label: string;
  handle: string | null;
  createdAt: string;
}

export interface AreaAudienceEntry {
  area: ToolArea;
  title: string;
  explanation: string;
  audienceMode: 'everyone' | 'restricted';
  allowedForMe: boolean;
  revision: string;
  updatedByPrincipalId: string | null;
  updatedAt: string;
  members: ToolAudienceSubjectEntry[];
}

export interface ConnectorToolShareSummary {
  audienceMode: 'restricted' | 'everyone';
  sharedWithMe: boolean;
  shareCount: number;
  shares?: ToolAudienceSubjectEntry[];
}

export interface ConnectorToolEntry {
  origin: 'connector_unit';
  serviceId: string;
  slug: string;
  name: string;
  description: string;
  status: string;
  visibilityTier: string;
  currentDescriptorVersion: number | null;
  isEnabled: boolean;
  hasSettingsRow: boolean;
  ownerPrincipalId: string | null;
  revision: string | null;
  audienceMode: 'restricted' | 'everyone';
  sharedWithMe: boolean;
  shareCount: number;
  canManageShares?: boolean;
  shares?: ToolAudienceSubjectEntry[];
  units: ConnectorUnitView[];
  legacyListedTools: LegacyListedToolView[];
}

export interface ConnectorToolSettingsRecord {
  serviceId: string;
  slug: string;
  name: string;
  isEnabled: boolean;
  audienceMode: 'restricted' | 'everyone';
  hasSettingsRow: boolean;
  ownerPrincipalId: string | null;
  revision: string | null;
  updatedByPrincipalId: string | null;
  updatedAt: string | null;
}

export interface ToolRegistrySettingsRecord {
  managerGroupPrincipalId: string | null;
  managerGroupName: string | null;
  revision: string;
  updatedByPrincipalId: string | null;
  updatedAt: string;
}

export interface SkillToolLinkRecord {
  id: string;
  skillId: string;
  serviceId: string | null;
  unitRef: string | null;
  builtinName: string | null;
  relationNote: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
}

export interface ToolMutationEvidence {
  seam: 'direct' | 'change-request';
  stepUp?: { tokenId: string; method: string };
  approvalId?: string;
  deciderStanding?: string;
}

function lower(value: string): string {
  return value.trim().toLowerCase();
}

function getMcpToolsMeta(): Array<{
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  plane: string;
  effect: string;
  requiredScope: string | null;
}> {
  const { MCP_TOOLS, toolEffect } = require('../mcp/registry') as typeof import('../mcp/registry');
  return MCP_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema as Record<string, unknown>,
    plane: tool.plane,
    effect: toolEffect(tool),
    requiredScope: tool.scope ?? null,
  }));
}

export class ToolRegistryService {
  /**
   * Active, local-only Tool Managers Group membership check (`F9 v1.5` §5.2).
   * Never reads `group_members.status` (non-existent) and never introduces direct `group_stewards` SQL (`LC-C2`).
   */
  async isToolManagerMember(queryable: Queryable, principalId: string | null | undefined): Promise<boolean> {
    if (!principalId || !UUID_PATTERN.test(principalId)) return false;
    const res = await queryable.query(
      `SELECT 1
         FROM tool_registry_settings trs
         JOIN principals gp ON gp.id = trs.manager_group_principal_id AND gp.kind = 'group' AND gp.status = 'active'
         JOIN groups g ON g.id = gp.id AND g.identity_provider_id IS NULL AND g.external_group_ref IS NULL
        WHERE trs.id = TRUE
          AND EXISTS (
            SELECT 1 FROM principals vp
             WHERE vp.id = $1::uuid AND vp.kind = 'human' AND vp.status = 'active'
               AND NOT vp.legacy_identity AND vp.parent_principal_id IS NULL
          )
          AND EXISTS (
            SELECT 1 FROM group_members gm
             WHERE gm.group_id = gp.id AND gm.account_principal_id = $1::uuid
          )
        LIMIT 1`,
      [principalId],
    );
    return res.rows.length > 0;
  }

  /** Resolve a Connector Service by UUID or slug (`kind = 'connector'`). */
  async resolveConnectorService(
    idOrSlug: string,
    queryable: Queryable = pool,
    forUpdate = false,
  ): Promise<{
    id: string;
    slug: string;
    name: string;
    description: string;
    kind: string;
    status: string;
    visibilityTier: string;
    principalId: string | null;
    createdByPrincipalId: string | null;
    currentDescriptorVersion: number | null;
  }> {
    const trimmed = typeof idOrSlug === 'string' ? idOrSlug.trim() : '';
    if (!trimmed) throw new ToolRegistryError(404, 'SERVICE_NOT_FOUND', 'Connector service not found');
    const byId = UUID_PATTERN.test(trimmed);
    const lock = forUpdate ? ' FOR UPDATE' : '';
    const res = await queryable.query(
      `SELECT id, slug, name, description, kind, status, visibility_tier, principal_id,
              created_by_principal_id, current_descriptor_version
         FROM services
        WHERE ${byId ? 'id = $1::uuid' : 'slug = $1'} AND kind = 'connector'${lock}`,
      [trimmed],
    );
    if (res.rows.length === 0) {
      throw new ToolRegistryError(404, 'SERVICE_NOT_FOUND', 'Connector service not found');
    }
    const r = res.rows[0];
    return {
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      description: String(r.description ?? ''),
      kind: String(r.kind),
      status: String(r.status),
      visibilityTier: String(r.visibility_tier ?? 'assigned-only'),
      principalId: r.principal_id ? String(r.principal_id) : null,
      createdByPrincipalId: r.created_by_principal_id ? String(r.created_by_principal_id) : null,
      currentDescriptorVersion: r.current_descriptor_version === null || r.current_descriptor_version === undefined
        ? null
        : Number(r.current_descriptor_version),
    };
  }

  async getConnectorSettings(serviceIdOrSlug: string, queryable: Queryable = pool): Promise<ConnectorToolSettingsRecord> {
    const svc = await this.resolveConnectorService(serviceIdOrSlug, queryable);
    const res = await queryable.query(
      `SELECT service_id, is_enabled, COALESCE(audience_mode, 'restricted') AS audience_mode,
              owner_principal_id, revision, updated_by_principal_id, updated_at
         FROM connector_tool_settings
        WHERE service_id = $1::uuid`,
      [svc.id],
    );
    const row = res.rows[0];
    return {
      serviceId: svc.id,
      slug: svc.slug,
      name: svc.name,
      isEnabled: row ? Boolean(row.is_enabled) : false,
      audienceMode: row?.audience_mode === 'everyone' ? 'everyone' : 'restricted',
      hasSettingsRow: Boolean(row),
      ownerPrincipalId: row?.owner_principal_id ? String(row.owner_principal_id) : null,
      revision: row?.revision ? String(row.revision) : null,
      updatedByPrincipalId: row?.updated_by_principal_id ? String(row.updated_by_principal_id) : null,
      updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
    };
  }

  async getManagerGroupSettings(queryable: Queryable = pool): Promise<ToolRegistrySettingsRecord> {
    const res = await queryable.query(
      `SELECT trs.manager_group_principal_id, g.name AS manager_group_name,
              trs.revision, trs.updated_by_principal_id, trs.updated_at
         FROM tool_registry_settings trs
         LEFT JOIN groups g ON g.id = trs.manager_group_principal_id
        WHERE trs.id = TRUE`,
    );
    const row = res.rows[0];
    if (!row) {
      return {
        managerGroupPrincipalId: null,
        managerGroupName: null,
        revision: '00000000-0000-0000-0000-000000000000',
        updatedByPrincipalId: null,
        updatedAt: new Date(0).toISOString(),
      };
    }
    return {
      managerGroupPrincipalId: row.manager_group_principal_id ? String(row.manager_group_principal_id) : null,
      managerGroupName: row.manager_group_name ? String(row.manager_group_name) : null,
      revision: String(row.revision),
      updatedByPrincipalId: row.updated_by_principal_id ? String(row.updated_by_principal_id) : null,
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  /**
   * Compute visible Connector service IDs under `F9 v1.5` §5.2:
   * `(tool:read OR tool_owner OR service:use/invoke) AND (service:read on services.id)
   *  AND (services.visibility_tier = 'unrestricted' OR caller is Service owner/assigned/exact-grantee)`.
   * Private (`assigned-only`) Connectors never leak through wildcard `tool:read` or `service:read` grants (`m5`).
   */
  private async connectorVisibilityTierAllowed(
    actor: AuthorizationActor,
    candidateIds: string[],
    queryable: Queryable = pool,
  ): Promise<Set<string>> {
    const unique = [...new Set(candidateIds.filter((id) => UUID_PATTERN.test(id)).map(lower))];
    if (unique.length === 0 || !actor.authenticated) return new Set();

    const blanketAdmin = authorizationService.authorizeResource(
      actor,
      'read',
      { type: 'service', id: '00000000-0000-4000-8000-000000000000' },
      [],
    ).allowed;
    if (blanketAdmin) {
      return new Set(unique);
    }

    const actorPrincipal = actor.principalId ? lower(actor.principalId) : null;
    if (!actorPrincipal) {
      const unrestricted = await queryable.query(
        `SELECT id::text AS id FROM services WHERE id = ANY($1::uuid[]) AND kind = 'connector' AND visibility_tier = 'unrestricted'`,
        [unique],
      );
      return new Set(unrestricted.rows.map((r) => lower(String(r.id))));
    }

    const chainPrincipals = new Set<string>([actorPrincipal]);
    if (actor.delegation?.links) {
      for (const link of actor.delegation.links) {
        if (link.principalId) chainPrincipals.add(lower(link.principalId));
      }
    }
    const principalList = [...chainPrincipals];

    const vis = await queryable.query(
      `SELECT se.id::text AS id
         FROM services se
         LEFT JOIN connector_tool_settings cts ON cts.service_id = se.id
        WHERE se.id = ANY($1::uuid[])
          AND se.kind = 'connector'
          AND (
            se.visibility_tier = 'unrestricted'
            OR se.created_by_principal_id = ANY($2::text[])
            OR se.principal_id = ANY($2::uuid[])
            OR cts.owner_principal_id = ANY($2::uuid[])
            OR (cts.owner_principal_id IS NOT NULL AND ${groupOwnerCondition({ owner: 'cts.owner_principal_id', account: '$3', tier: 'use' })})
            OR EXISTS (
              SELECT 1 FROM grants g
               WHERE g.resource_id = se.id
                 AND g.resource_type IN ('tool', 'service')
                 AND (g.expires_at IS NULL OR g.expires_at > NOW())
                 AND (
                   (g.grantee_type = 'principal' AND g.grantee_id = ANY($2::uuid[]))
                   OR (g.grantee_type = 'group' AND EXISTS (
                     SELECT 1 FROM group_members gm
                      WHERE gm.group_id = g.grantee_id AND gm.account_principal_id = $3::uuid
                   ))
                 )
            )
            OR EXISTS (
              SELECT 1 FROM tasks t
               WHERE t.execution_service_id = se.id
                 AND (t.owner_principal_id = ANY($2::uuid[])
                      OR t.shepherd_principal_id = ANY($2::uuid[])
                      OR t.verifier_principal_id = ANY($2::uuid[])
                      OR t.account_owner_principal_id = ANY($2::uuid[]))
            )
          )`,
      [unique, principalList, actorPrincipal],
    );
    return new Set(vis.rows.map((r) => lower(String(r.id))));
  }

  async visibleConnectorServiceIds(
    actor: AuthorizationActor,
    candidateIds: string[],
    queryable: Queryable = pool,
  ): Promise<Set<string>> {
    const unique = [...new Set(candidateIds.filter((id) => UUID_PATTERN.test(id)).map(lower))];
    if (unique.length === 0 || !actor.authenticated) return new Set();

    const [toolRead, toolWrite, serviceRead] = await Promise.all([
      authorizationRepository.authorizedIds(actor, 'tool', unique, 'read', queryable),
      authorizationRepository.authorizedIds(actor, 'tool', unique, 'write', queryable),
      authorizationRepository.authorizedIds(actor, 'service', unique, 'read', queryable),
    ]);

    const sharedVisibleIds = new Set<string>();
    const needShareCheck = unique.filter((id) =>
      serviceRead.has(id) && !(toolRead.has(id) || toolWrite.has(id)));
    if (needShareCheck.length > 0) {
      const unresRows = await queryable.query(
        `SELECT se.id::text AS id, COALESCE(cts.audience_mode, 'restricted') AS audience_mode, cts.owner_principal_id::text AS owner_principal_id
           FROM services se
           LEFT JOIN connector_tool_settings cts ON cts.service_id = se.id
          WHERE se.id = ANY($1::uuid[]) AND se.kind = 'connector' AND se.visibility_tier = 'unrestricted'`,
        [needShareCheck],
      );
      for (const r of unresRows.rows) {
        const sid = lower(String(r.id));
        if (await this.isConnectorSharedWithActor(queryable, actor, sid, String(r.audience_mode), r.owner_principal_id ? String(r.owner_principal_id) : null)) {
          sharedVisibleIds.add(sid);
        }
      }
    }

    const passedToolAndService = unique.filter((id) =>
      serviceRead.has(id) && (toolRead.has(id) || toolWrite.has(id) || sharedVisibleIds.has(id)));
    if (passedToolAndService.length === 0) return new Set();
    return this.connectorVisibilityTierAllowed(actor, passedToolAndService, queryable);
  }

  private async readableSkillLinksFor(
    actor: AuthorizationActor,
    queryable: Queryable = pool,
  ): Promise<SkillToolLinkRecord[]> {
    const res = await queryable.query(
      `SELECT stl.id, stl.skill_id, stl.service_id, stl.unit_ref, stl.builtin_name,
              stl.relation_note, stl.created_by_principal_id, stl.created_at,
              sk.name AS skill_name
         FROM skill_tool_links stl
         JOIN skills sk ON sk.id = stl.skill_id
        ORDER BY stl.created_at ASC, stl.id ASC`,
    );
    if (res.rows.length === 0) return [];
    const skillIds = [...new Set(res.rows.map((r) => String(r.skill_id)))];
    const readableSkills = await authorizationRepository.authorizedIds(actor, 'skill', skillIds, 'read', queryable);
    return res.rows
      .filter((r) => readableSkills.has(String(r.skill_id)))
      .map((r) => ({
        id: String(r.id),
        skillId: String(r.skill_id),
        skillName: String(r.skill_name),
        serviceId: r.service_id ? String(r.service_id) : null,
        unitRef: r.unit_ref ? String(r.unit_ref) : null,
        builtinName: r.builtin_name ? String(r.builtin_name) : null,
        relationNote: r.relation_note ? String(r.relation_note) : null,
        createdByPrincipalId: r.created_by_principal_id ? String(r.created_by_principal_id) : null,
        createdAt: new Date(r.created_at).toISOString(),
      })) as Array<SkillToolLinkRecord & { skillName: string }>;
  }


  /**
   * Resolve `effectivePersonId` for human, agent, or connector/service actors
   * (Amendment v1.6 §3.2, Reviewer Note 2: `services` has NO `services.owner` column;
   * resolve via `principals.parent_principal_id` / `connector_tool_settings.owner_principal_id`).
   */
  async resolveEffectivePersonId(
    queryable: Queryable,
    actor: AuthorizationActor | null | undefined,
  ): Promise<string | null> {
    if (!actor || !actor.authenticated) return null;
    if (actor.principalId && UUID_PATTERN.test(actor.principalId)) {
      let currentId: string | null = lower(actor.principalId);
      const visited = new Set<string>();
      for (let depth = 0; depth < 6 && currentId; depth += 1) {
        if (visited.has(currentId)) break;
        visited.add(currentId);
        const res = await queryable.query(
          `SELECT id::text AS id, kind, status, parent_principal_id::text AS parent_principal_id, legacy_identity
             FROM principals
            WHERE id = $1::uuid
            LIMIT 1`,
          [currentId],
        );
        const row = res.rows[0];
        if (!row || row.status !== 'active') return null;
        if (row.kind === 'human' && !row.parent_principal_id && !row.legacy_identity) {
          return lower(String(row.id));
        }
        if (row.kind === 'service' && !row.parent_principal_id) {
          const svcOwner = await queryable.query(
            `SELECT cts.owner_principal_id::text AS owner_principal_id
               FROM services se
               JOIN connector_tool_settings cts ON cts.service_id = se.id
              WHERE se.principal_id = $1::uuid
              LIMIT 1`,
            [currentId],
          );
          const ownerId = svcOwner.rows[0]?.owner_principal_id ? String(svcOwner.rows[0].owner_principal_id) : null;
          if (ownerId && UUID_PATTERN.test(ownerId)) {
            currentId = lower(ownerId);
            continue;
          }
        }
        currentId = row.parent_principal_id ? lower(String(row.parent_principal_id)) : null;
      }
      return null;
    }
    return null;
  }

  private async isPrincipalOrGroupOwner(
    queryable: Queryable,
    personId: string,
    subjectType: 'account' | 'group',
    subjectId: string,
  ): Promise<boolean> {
    if (subjectType === 'account') {
      return lower(personId) === lower(subjectId);
    }
    const res = await queryable.query(
      `SELECT 1
         FROM group_members gm
         JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
        WHERE gm.group_id = $1::uuid
          AND gm.account_principal_id = $2::uuid
        LIMIT 1`,
      [subjectId, personId],
    );
    return res.rows.length > 0;
  }

  async isAreaAllowedForActor(
    queryable: Queryable,
    actor: AuthorizationActor | null | undefined,
    area: ToolArea,
  ): Promise<boolean> {
    if (!actor || !actor.authenticated) return false;
    if (actor.scopes?.includes(ROOT_SCOPE)) return true;

    let mode = 'everyone';
    const res = await queryable.query(
      `SELECT audience_mode FROM tool_area_audiences WHERE area = $1 LIMIT 1`,
      [area],
    );
    if (res && Array.isArray(res.rows) && res.rows.length > 0) {
      mode = String(res.rows[0].audience_mode ?? 'everyone');
    }
    if (mode !== 'restricted') return true;

    const personId = await this.resolveEffectivePersonId(queryable, actor);
    if (!personId) return false;

    const mem = await queryable.query(
      `SELECT 1
         FROM tool_area_audience_members m
        WHERE m.area = $1
          AND (
            (m.subject_type = 'account' AND m.subject_id = $2::uuid)
            OR (
              m.subject_type = 'group'
              AND EXISTS (
                SELECT 1
                  FROM group_members gm
                  JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
                 WHERE gm.group_id = m.subject_id
                   AND gm.account_principal_id = $2::uuid
              )
            )
          )
        LIMIT 1`,
      [area, personId],
    );
    return mem.rows.length > 0;
  }

  resolveMcpToolArea(toolName: string, args?: Record<string, unknown>): ToolArea | null {
    // E1149: who-am-I is never blocked by any area restriction.
    if (toolName === 'relayhall_principal_whoami') return null;
    // E1149: session start-up/bootstrap is never blocked; task/phase/project briefs map to their own area.
    if (toolName === 'relayhall_brief_compile') {
      const hasTask = typeof args?.taskId === 'string' && args.taskId.length > 0;
      const hasPhase = typeof args?.phaseId === 'string' && args.phaseId.length > 0;
      const hasProject = typeof args?.projectId === 'string' && args.projectId.length > 0;
      if (args?.session === true && !hasTask && !hasPhase && !hasProject) return null;
      if (hasProject && !hasTask && !hasPhase && args?.session !== true) return 'projects';
      if (hasPhase && !hasTask && !hasProject && args?.session !== true) return 'phases';
      return 'tasks';
    }
    const meta = getBuiltinToolHumanMetadata(toolName);
    return meta ? meta.area : null;
  }

  async isMcpToolAreaAllowed(
    toolName: string,
    caller: { principalId: string | null; delegationLinks: any[] | null; scopes?: string[] | null } | null,
    args?: Record<string, unknown>,
  ): Promise<{ allowed: boolean; area?: ToolArea }> {
    const area = this.resolveMcpToolArea(toolName, args);
    if (!area) return { allowed: true };
    if (!caller) return { allowed: false, area };
    const actor: AuthorizationActor = {
      principalId: caller.principalId,
      handle: '',
      role: null,
      scopes: caller.scopes ?? null,
      authenticated: Boolean(caller.principalId) || Boolean(caller.scopes?.includes(ROOT_SCOPE)),
      delegation: caller.delegationLinks && caller.delegationLinks.length > 1
        ? { links: caller.delegationLinks }
        : null,
    };
    const allowed = await this.isAreaAllowedForActor(pool, actor, area);
    return { allowed, area };
  }

  async isConnectorSharedWithActor(
    queryable: Queryable,
    actor: AuthorizationActor | null | undefined,
    serviceId: string,
    audienceMode?: string | null,
    ownerPrincipalId?: string | null,
  ): Promise<boolean> {
    if (!actor || !actor.authenticated) return false;
    let mode = audienceMode;
    let ownerId = ownerPrincipalId;
    if (mode === undefined || ownerId === undefined) {
      const row = (await queryable.query(
        `SELECT COALESCE(audience_mode, 'restricted') AS audience_mode, owner_principal_id::text AS owner_principal_id
           FROM connector_tool_settings
          WHERE service_id = $1::uuid
          LIMIT 1`,
        [serviceId],
      )).rows[0];
      mode = row ? String(row.audience_mode) : 'restricted';
      ownerId = row?.owner_principal_id ? String(row.owner_principal_id) : null;
    }
    if (mode === 'everyone') return true;
    if (actor.scopes?.includes(ROOT_SCOPE) && !actor.principalId) return true;

    const personId = await this.resolveEffectivePersonId(queryable, actor);
    if (!personId) return false;

    if (ownerId && UUID_PATTERN.test(ownerId)) {
      if (lower(ownerId) === lower(personId)) return true;
      if (await this.isPrincipalOrGroupOwner(queryable, personId, 'group', ownerId)) return true;
    }

    const shared = await queryable.query(
      `SELECT 1
         FROM connector_tool_shares s
        WHERE s.service_id = $1::uuid
          AND (
            (s.subject_type = 'account' AND s.subject_id = $2::uuid)
            OR (
              s.subject_type = 'group'
              AND EXISTS (
                SELECT 1
                  FROM group_members gm
                  JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
                 WHERE gm.group_id = s.subject_id
                   AND gm.account_principal_id = $2::uuid
              )
            )
          )
        LIMIT 1`,
      [serviceId, personId],
    );
    return shared.rows.length > 0;
  }

  async listAreaAudiences(
    actor: AuthorizationActor,
    includeMembers = false,
    queryable: Queryable = pool,
  ): Promise<AreaAudienceEntry[]> {
    const res = await queryable.query(
      `SELECT area, audience_mode, revision::text AS revision, updated_by_principal_id::text AS updated_by_principal_id, updated_at
         FROM tool_area_audiences`,
    );
    const byArea = new Map<string, any>();
    for (const row of res.rows) byArea.set(String(row.area), row);

    const membersByArea = new Map<string, ToolAudienceSubjectEntry[]>();
    if (includeMembers) {
      const mRes = await queryable.query(
        `SELECT m.area, m.subject_type, m.subject_id::text AS subject_id, m.created_at,
                COALESCE(g.name, p.display_name, p.handle) AS label, p.handle
           FROM tool_area_audience_members m
           JOIN principals p ON p.id = m.subject_id
           LEFT JOIN groups g ON g.id = m.subject_id
          ORDER BY m.area ASC, m.subject_type ASC, label ASC`,
      );
      for (const mr of mRes.rows) {
        const areaKey = String(mr.area);
        const list = membersByArea.get(areaKey) ?? [];
        list.push({
          subjectType: mr.subject_type === 'group' ? 'group' : 'account',
          subjectId: String(mr.subject_id),
          label: String(mr.label ?? mr.subject_id),
          handle: mr.handle ? String(mr.handle) : null,
          createdAt: new Date(mr.created_at).toISOString(),
        });
        membersByArea.set(areaKey, list);
      }
    }

    const entries: AreaAudienceEntry[] = [];
    for (const info of TOOL_AREA_INFO) {
      const row = byArea.get(info.area);
      const audienceMode = row?.audience_mode === 'restricted' ? 'restricted' : 'everyone';
      const allowedForMe = await this.isAreaAllowedForActor(queryable, actor, info.area);
      entries.push({
        area: info.area,
        title: info.title,
        explanation: info.explanation,
        audienceMode,
        allowedForMe,
        revision: row?.revision ? String(row.revision) : '00000000-0000-0000-0000-000000000000',
        updatedByPrincipalId: row?.updated_by_principal_id ? String(row.updated_by_principal_id) : null,
        updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : new Date(0).toISOString(),
        members: membersByArea.get(info.area) ?? [],
      });
    }
    return entries;
  }

  async checkAreaAudienceSubject(
    queryable: Queryable,
    subjectType: 'account' | 'group',
    subjectId: string,
  ): Promise<void> {
    await this.validateAudienceSubjects(queryable, [{ subjectType, subjectId }]);
  }

  private async validateAudienceSubjects(
    queryable: Queryable,
    rawSubjects: unknown,
  ): Promise<Array<{ subjectType: 'account' | 'group'; subjectId: string }>> {
    if (rawSubjects === undefined) return [];
    if (!Array.isArray(rawSubjects)) {
      throw new ToolRegistryError(422, 'INVALID_AUDIENCE_SUBJECTS', 'subjects must be an array of { subjectType, subjectId }');
    }
    if (rawSubjects.length > 250) {
      throw new ToolRegistryError(422, 'INVALID_AUDIENCE_SUBJECTS', 'At most 250 audience entries may be set at once');
    }
    const seen = new Set<string>();
    const out: Array<{ subjectType: 'account' | 'group'; subjectId: string }> = [];
    for (const entry of rawSubjects) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new ToolRegistryError(422, 'INVALID_AUDIENCE_SUBJECTS', 'Each subject must be an object { subjectType, subjectId }');
      }
      const obj = entry as Record<string, unknown>;
      const subjectType = obj.subjectType;
      const subjectId = typeof obj.subjectId === 'string' ? lower(obj.subjectId) : '';
      if ((subjectType !== 'account' && subjectType !== 'group') || !UUID_PATTERN.test(subjectId)) {
        throw new ToolRegistryError(422, 'INVALID_AUDIENCE_SUBJECTS', 'Each subject needs subjectType (account|group) and UUID subjectId');
      }
      const key = `${subjectType}:${subjectId}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const pRes = await queryable.query(
        `SELECT p.kind, p.status, p.parent_principal_id, p.legacy_identity,
                EXISTS (SELECT 1 FROM groups g WHERE g.id = p.id) AS has_group
           FROM principals p
          WHERE p.id = $1::uuid
          LIMIT 1`,
        [subjectId],
      );
      const row = pRes.rows[0];
      const valid = row
        && row.status === 'active'
        && ((subjectType === 'account' && row.kind === 'human' && !row.parent_principal_id && !row.legacy_identity)
          || (subjectType === 'group' && row.kind === 'group' && row.has_group === true));
      if (!valid) {
        throw new ToolRegistryError(
          422,
          'INVALID_AUDIENCE_SUBJECTS',
          'Audience subjects must be active human Accounts or active Groups',
        );
      }
      out.push({ subjectType, subjectId });
    }
    return out;
  }

  async setAreaAudienceWithin(
    client: PoolClient,
    areaRaw: string,
    audienceModeRaw: unknown,
    rawMembers: unknown,
    auditActor: AuditActor,
    stepUp: { tokenId: string; method: string },
  ): Promise<AreaAudienceEntry> {
    if (!isToolArea(areaRaw)) {
      throw new ToolRegistryError(404, 'TOOL_AREA_NOT_FOUND', 'Tool area not found');
    }
    if (audienceModeRaw !== 'everyone' && audienceModeRaw !== 'restricted') {
      throw new ToolRegistryError(422, 'INVALID_AUDIENCE_MODE', "audienceMode must be 'everyone' or 'restricted'");
    }
    if (
      audienceModeRaw === 'restricted'
      && (rawMembers === undefined || rawMembers === null || (Array.isArray(rawMembers) && rawMembers.length === 0))
    ) {
      throw new ToolRegistryError(
        400,
        'EMPTY_AREA_AUDIENCE',
        'At least one active person or Group must be included when restricting a tool area',
        { field: 'members' },
      );
    }
    const members = audienceModeRaw === 'restricted'
      ? await this.validateAudienceSubjects(client, rawMembers)
      : [];
    if (audienceModeRaw === 'restricted' && members.length === 0) {
      throw new ToolRegistryError(
        400,
        'EMPTY_AREA_AUDIENCE',
        'At least one active person or Group must be included when restricting a tool area',
        { field: 'members' },
      );
    }

    await client.query(
      `INSERT INTO tool_area_audiences (area, audience_mode, updated_by_principal_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (area) DO UPDATE
         SET audience_mode = EXCLUDED.audience_mode,
             revision = gen_random_uuid(),
             updated_by_principal_id = EXCLUDED.updated_by_principal_id,
             updated_at = NOW()`,
      [areaRaw, audienceModeRaw, auditActor.principalId ?? null],
    );
    await client.query('DELETE FROM tool_area_audience_members WHERE area = $1', [areaRaw]);
    for (const m of members) {
      await client.query(
        `INSERT INTO tool_area_audience_members (area, subject_type, subject_id, added_by_principal_id)
         VALUES ($1, $2, $3::uuid, $4)`,
        [areaRaw, m.subjectType, m.subjectId, auditActor.principalId ?? null],
      );
    }
    await auditService.record({
      action: 'tool.area.audience',
      actor: auditActor,
      resourceType: 'service',
      resourceId: `tool-area:${areaRaw}`,
      metadata: {
        area: areaRaw,
        audienceMode: audienceModeRaw,
        memberCount: members.length,
        stepUpTokenId: stepUp.tokenId,
        stepUpMethod: stepUp.method,
      },
    }, client);

    const all = await this.listAreaAudiences(
      { principalId: auditActor.principalId ?? null, handle: auditActor.handle ?? '', role: 'admin', scopes: [ROOT_SCOPE], authenticated: true },
      true,
      client,
    );
    return all.find((entry) => entry.area === areaRaw)!;
  }

  async canManageConnectorShares(
    queryable: Queryable,
    actor: AuthorizationActor,
    ownerPrincipalId: string | null,
    isAdminSessionFlag: boolean,
  ): Promise<boolean> {
    if (isAdminSessionFlag || actor.scopes?.includes(ROOT_SCOPE)) return true;
    if (!actor.principalId) return false;
    if (await this.isToolManagerMember(queryable, actor.principalId)) return true;
    if (ownerPrincipalId && UUID_PATTERN.test(ownerPrincipalId)) {
      if (lower(ownerPrincipalId) === lower(actor.principalId)) return true;
      if (await this.isPrincipalOrGroupOwner(queryable, actor.principalId, 'group', ownerPrincipalId)) return true;
    }
    return false;
  }

  async getConnectorShares(
    actor: AuthorizationActor,
    serviceIdOrSlug: string,
    isAdminSessionFlag = false,
    queryable: Queryable = pool,
  ): Promise<ConnectorToolShareSummary & { serviceId: string; slug: string; name: string }> {
    const svc = await this.resolveConnectorService(serviceIdOrSlug, queryable);
    const visible = await this.visibleConnectorServiceIds(actor, [svc.id], queryable);
    if (!visible.has(lower(svc.id))) {
      throw new ToolRegistryError(404, 'SERVICE_NOT_FOUND', 'Connector service not found');
    }
    const settings = await this.getConnectorSettings(svc.id, queryable);
    const canManage = await this.canManageConnectorShares(queryable, actor, settings.ownerPrincipalId, isAdminSessionFlag);
    if (!canManage) {
      throw new ToolRegistryError(403, 'FORBIDDEN', 'Owner, administrator, or Tool Managers Group membership required');
    }
    const res = await queryable.query(
      `SELECT s.subject_type, s.subject_id::text AS subject_id, s.created_at,
              COALESCE(g.name, p.display_name, p.handle) AS label, p.handle
         FROM connector_tool_shares s
         JOIN principals p ON p.id = s.subject_id
         LEFT JOIN groups g ON g.id = s.subject_id
        WHERE s.service_id = $1::uuid
        ORDER BY s.subject_type ASC, label ASC`,
      [svc.id],
    );
    const shares: ToolAudienceSubjectEntry[] = res.rows.map((r) => ({
      subjectType: r.subject_type === 'group' ? 'group' : 'account',
      subjectId: String(r.subject_id),
      label: String(r.label ?? r.subject_id),
      handle: r.handle ? String(r.handle) : null,
      createdAt: new Date(r.created_at).toISOString(),
    }));
    const sharedWithMe = await this.isConnectorSharedWithActor(queryable, actor, svc.id, settings.audienceMode, settings.ownerPrincipalId);
    return {
      serviceId: svc.id,
      slug: svc.slug,
      name: svc.name,
      audienceMode: settings.audienceMode,
      sharedWithMe,
      shareCount: shares.length,
      shares,
    };
  }

  async setConnectorSharesWithin(
    client: PoolClient,
    actor: AuthorizationActor,
    auditActor: AuditActor,
    serviceId: string,
    audienceModeRaw: unknown,
    rawShares: unknown,
    isAdminSessionFlag: boolean,
    stepUp: { tokenId: string; method: string },
  ): Promise<ConnectorToolShareSummary & { serviceId: string; slug: string; name: string }> {
    const svc = await this.resolveConnectorService(serviceId, client, true);
    if (audienceModeRaw !== 'everyone' && audienceModeRaw !== 'restricted') {
      throw new ToolRegistryError(422, 'INVALID_AUDIENCE_MODE', "audienceMode must be 'everyone' or 'restricted'");
    }
    const settingsRes = await client.query(
      'SELECT owner_principal_id::text AS owner_principal_id FROM connector_tool_settings WHERE service_id = $1::uuid FOR UPDATE',
      [svc.id],
    );
    const ownerPrincipalId = settingsRes.rows[0]?.owner_principal_id
      ? String(settingsRes.rows[0].owner_principal_id)
      : null;
    const canManage = await this.canManageConnectorShares(client, actor, ownerPrincipalId, isAdminSessionFlag);
    if (!canManage) {
      throw new ToolRegistryError(403, 'FORBIDDEN', 'Owner, administrator, or Tool Managers Group membership required');
    }
    const shares = audienceModeRaw === 'restricted'
      ? await this.validateAudienceSubjects(client, rawShares)
      : [];

    await client.query(
      `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, updated_by_principal_id)
       VALUES ($1::uuid, FALSE, $2, $3)
       ON CONFLICT (service_id) DO UPDATE
         SET audience_mode = EXCLUDED.audience_mode,
             revision = gen_random_uuid(),
             updated_by_principal_id = EXCLUDED.updated_by_principal_id,
             updated_at = NOW()`,
      [svc.id, audienceModeRaw, auditActor.principalId ?? null],
    );
    await client.query('DELETE FROM connector_tool_shares WHERE service_id = $1::uuid', [svc.id]);
    for (const s of shares) {
      await client.query(
        `INSERT INTO connector_tool_shares (service_id, subject_type, subject_id, granted_by_principal_id)
         VALUES ($1::uuid, $2, $3::uuid, $4)`,
        [svc.id, s.subjectType, s.subjectId, auditActor.principalId ?? null],
      );
    }
    await auditService.record({
      action: 'tool.connector.share',
      actor: auditActor,
      resourceType: 'service',
      resourceId: svc.id,
      metadata: {
        serviceId: svc.id,
        slug: svc.slug,
        audienceMode: audienceModeRaw,
        shareCount: shares.length,
        stepUpTokenId: stepUp.tokenId,
        stepUpMethod: stepUp.method,
      },
    }, client);

    return this.getConnectorShares(actor, svc.id, isAdminSessionFlag, client);
  }

  /**
   * Validate an optional Connector endpoint URL via SSRF policy (`outboundAddressPolicy`, E970).
   */
  async validateOutboundConnectorUrl(rawUrl: string): Promise<string> {
    const trimmed = rawUrl.trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new ToolRegistryError(422, 'OUTBOUND_URL_REJECTED', 'Connector endpoint URL must be a valid http or https URL');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new ToolRegistryError(422, 'OUTBOUND_URL_REJECTED', 'Connector endpoint URL must use http or https');
    }
    if (parsed.username || parsed.password) {
      throw new ToolRegistryError(422, 'OUTBOUND_URL_REJECTED', 'Connector endpoint URL must not carry inline credentials');
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!hostname) {
      throw new ToolRegistryError(422, 'OUTBOUND_URL_REJECTED', 'Connector endpoint URL must include a hostname');
    }
    if (net.isIP(hostname)) {
      const verdict = outboundAddressVerdict(hostname);
      if (!verdict.allowed) {
        throw new ToolRegistryError(422, 'OUTBOUND_URL_REJECTED', `Connector endpoint IP address rejected (${verdict.reason})`);
      }
      return parsed.toString();
    }
    let resolved: Array<{ address: string }>;
    try {
      resolved = await dns.lookup(hostname, { all: true });
    } catch {
      throw new ToolRegistryError(422, 'OUTBOUND_URL_REJECTED', 'Connector endpoint hostname could not be resolved');
    }
    if (!resolved || resolved.length === 0) {
      throw new ToolRegistryError(422, 'OUTBOUND_URL_REJECTED', 'Connector endpoint hostname resolved to no addresses');
    }
    for (const entry of resolved) {
      const verdict = outboundAddressVerdict(entry.address);
      if (!verdict.allowed) {
        throw new ToolRegistryError(422, 'OUTBOUND_URL_REJECTED', `Connector endpoint resolved to disallowed address (${verdict.reason})`);
      }
    }
    return parsed.toString();
  }

  /**
   * Guided "Add tool" Connector registration (`E1132`, Reviewer Note 3).
   * Arrives with `is_enabled = FALSE` and `audience_mode = 'restricted'` (0 shares).
   * Refuses bare URL tools (`422 BARE_URL_TOOL_FORBIDDEN`) and SSRF-unsafe URLs (`422 OUTBOUND_URL_REJECTED`).
   */
  async createGuidedConnectorToolWithin(
    client: PoolClient,
    actor: AuthorizationActor,
    auditActor: AuditActor,
    input: {
      slug: unknown;
      name: unknown;
      description: unknown;
      kind?: unknown;
      bareUrl?: unknown;
      area?: unknown;
      deliveryMode?: unknown;
      endpointUrl?: unknown;
      ownerPrincipalId?: unknown;
      visibilityTier?: unknown;
      units?: unknown;
      issueCredential?: unknown;
    },
    boardEndpoint: string,
    stepUp: { tokenId: string; method: string },
  ): Promise<{
    connector: ConnectorToolEntry;
    service: unknown;
    onboarding?: ReturnType<typeof composeOnboardingPack>;
  }> {
    if (input.bareUrl === true || (input.kind !== undefined && input.kind !== 'connector')) {
      throw new ToolRegistryError(
        422,
        'BARE_URL_TOOL_FORBIDDEN',
        'Bare web addresses cannot be registered as tools; wrap every external tool in a Connector.',
      );
    }
    const deliveryModeRaw = input.deliveryMode ?? 'poll';
    if (deliveryModeRaw !== 'poll' && deliveryModeRaw !== 'webhook') {
      if (deliveryModeRaw === 'http_endpoint' || deliveryModeRaw === 'url' || deliveryModeRaw === 'bare_url') {
        throw new ToolRegistryError(
          422,
          'BARE_URL_TOOL_FORBIDDEN',
          'Bare web addresses cannot be registered as tools; wrap every external tool in a Connector.',
        );
      }
      throw new ToolRegistryError(422, 'INVALID_DELIVERY_MODE', "deliveryMode must be 'poll' or 'webhook'");
    }
    const visibilityTierRaw = input.visibilityTier ?? 'unrestricted';
    if (visibilityTierRaw !== 'unrestricted' && visibilityTierRaw !== 'assigned-only') {
      throw new ToolRegistryError(422, 'INVALID_VISIBILITY_TIER', "visibilityTier must be 'unrestricted' or 'assigned-only'");
    }
    if (input.area !== undefined && !isToolArea(input.area)) {
      throw new ToolRegistryError(422, 'INVALID_TOOL_AREA', `area must be one of: ${TOOL_AREAS.join(', ')}`);
    }
    const defaultArea: ToolArea = input.area === undefined ? 'rest' : (input.area as ToolArea);

    let validatedEndpointUrl: string | null = null;
    if (input.endpointUrl !== undefined && input.endpointUrl !== null && String(input.endpointUrl).trim() !== '') {
      if (typeof input.endpointUrl !== 'string') {
        throw new ToolRegistryError(422, 'OUTBOUND_URL_REJECTED', 'endpointUrl must be a string');
      }
      validatedEndpointUrl = await this.validateOutboundConnectorUrl(input.endpointUrl);
    } else if (deliveryModeRaw === 'webhook') {
      throw new ToolRegistryError(422, 'OUTBOUND_URL_REJECTED', 'A Connector using webhook delivery requires a validated Connector endpointUrl');
    }

    const requestedOwner = input.ownerPrincipalId === undefined || input.ownerPrincipalId === null || input.ownerPrincipalId === ''
      ? (actor.principalId ?? null)
      : String(input.ownerPrincipalId);
    const validatedOwnerId = await this.validateConnectorOwnerValue(requestedOwner, client);

    let connectorParentAccountId = actor.principalId ?? null;
    if (validatedOwnerId) {
      const ownerRow = (await client.query(
        'SELECT kind, parent_principal_id, legacy_identity, status FROM principals WHERE id = $1::uuid',
        [validatedOwnerId],
      )).rows[0];
      if (ownerRow && ownerRow.kind === 'human' && !ownerRow.parent_principal_id && !ownerRow.legacy_identity && ownerRow.status === 'active') {
        connectorParentAccountId = validatedOwnerId;
      }
    }
    if (!connectorParentAccountId) {
      throw new ToolRegistryError(422, 'CONNECTOR_NEEDS_ACCOUNT', 'Connector registration requires an active human Account');
    }

    let rawUnits: unknown[] = [];
    if (input.units !== undefined) {
      if (!Array.isArray(input.units)) {
        throw new ToolRegistryError(422, 'DESCRIPTOR_INVALID_UNITS', 'units must be an array');
      }
      rawUnits = input.units.map((u) => {
        if (!u || typeof u !== 'object' || Array.isArray(u)) return u;
        const obj = u as Record<string, unknown>;
        return obj.area === undefined ? { ...obj, area: defaultArea } : obj;
      });
    }
    const descriptorPayload = validateDescriptor({ options: [], units: rawUnits });

    const service = await serviceRegistry.register(
      {
        slug: input.slug,
        name: input.name,
        description: input.description,
        kind: 'connector',
        runtimeMode: 'direct',
        telemetryTier: 'none',
        ownerAccountId: connectorParentAccountId,
        descriptor: descriptorPayload,
      },
      actor.principalId ?? actor.handle ?? 'admin',
      { transaction: client },
    );

    const svcId = String((service as any).id);
    const webhookSecret = deliveryModeRaw === 'webhook' ? crypto.randomBytes(24).toString('hex') : null;
    await client.query(
      `UPDATE services
          SET status = 'published',
              delivery_mode = $2,
              delivery_endpoint = $3,
              delivery_secret = CASE WHEN $2 = 'webhook' THEN COALESCE(delivery_secret, $4) ELSE delivery_secret END,
              visibility_tier = $5,
              updated_at = NOW()
        WHERE id = $1::uuid`,
      [svcId, deliveryModeRaw, deliveryModeRaw === 'webhook' ? validatedEndpointUrl : null, webhookSecret, visibilityTierRaw],
    );

    await client.query(
      `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, owner_principal_id, updated_by_principal_id)
       VALUES ($1::uuid, FALSE, 'restricted', $2, $3)
       ON CONFLICT (service_id) DO UPDATE
         SET is_enabled = FALSE,
             audience_mode = 'restricted',
             owner_principal_id = EXCLUDED.owner_principal_id,
             revision = gen_random_uuid(),
             updated_by_principal_id = EXCLUDED.updated_by_principal_id,
             updated_at = NOW()`,
      [svcId, validatedOwnerId, auditActor.principalId ?? null],
    );

    let onboarding: ReturnType<typeof composeOnboardingPack> | undefined;
    if (input.issueCredential !== false) {
      const paired = await client.query('SELECT principal_id FROM services WHERE id = $1::uuid', [svcId]);
      const connectorPrincipalId = paired.rows[0]?.principal_id ? String(paired.rows[0].principal_id) : null;
      if (connectorPrincipalId) {
        const spec = (input.issueCredential && typeof input.issueCredential === 'object')
          ? input.issueCredential as Record<string, unknown>
          : {};
        const reqScopes = Array.isArray(spec.scopes) && spec.scopes.length > 0
          ? spec.scopes.map(String)
          : ['services:invoke', 'tasks:read', 'tasks:write'];
        const label = typeof spec.label === 'string' && spec.label.trim() ? spec.label.trim() : `${String((service as any).slug)}-connector`;
        const transport = spec.transport === 'mcp' || spec.transport === 'api' ? spec.transport : 'any';
        const issued = await principalService.issueCredential({
          principalId: connectorPrincipalId,
          scopes: reqScopes,
          label,
          transport,
          createdByPrincipalId: actor.principalId ?? null,
        }, auditActor, client);
        onboarding = composeOnboardingPack({
          endpoint: boardEndpoint,
          credential: {
            credentialId: issued.credentialId,
            keyId: issued.keyId,
            secretOnce: issued.fullKey,
            expiresAt: null,
            transport,
          },
          scopes: reqScopes,
          rules: [],
        });
      }
    }

    await auditService.record({
      action: 'tool.connector.create',
      actor: auditActor,
      resourceType: 'service',
      resourceId: svcId,
      metadata: {
        serviceId: svcId,
        slug: String((service as any).slug),
        deliveryMode: deliveryModeRaw,
        visibilityTier: visibilityTierRaw,
        ownerPrincipalId: validatedOwnerId,
        isEnabled: false,
        audienceMode: 'restricted',
        stepUpTokenId: stepUp.tokenId,
        stepUpMethod: stepUp.method,
      },
    }, client);

    const refreshed = await this.getTool(actor, svcId, client);
    return {
      connector: (refreshed as { origin: 'connector_unit'; connector: ConnectorToolEntry }).connector,
      service: { ...(service as unknown as Record<string, unknown>), status: 'published', visibilityTier: visibilityTierRaw, deliveryMode: deliveryModeRaw },
      ...(onboarding ? { onboarding } : {}),
    };
  }

  async refreshConnectorUnits(
    actor: AuthorizationActor,
    auditActor: AuditActor,
    serviceIdOrSlug: string,
  ): Promise<{ serviceId: string; slug: string; syncRequested: boolean }> {
    const svc = await this.resolveConnectorService(serviceIdOrSlug);
    const svcPoint = await authorizationRepository.authorizePoint(actor, 'service', svc.id, 'read');
    if (!svcPoint.exists || !svcPoint.allowed || !(await this.connectorVisibilityTierAllowed(actor, [svc.id])).has(lower(svc.id))) {
      throw new ToolRegistryError(404, 'SERVICE_NOT_FOUND', 'Connector service not found');
    }
    await feedEventService.emit(pool, {
      name: 'service.units_sync_requested',
      objectType: 'service',
      objectId: svc.id,
      projectId: null,
      ownerPrincipalId: svc.principalId ?? null,
      actorPrincipalId: auditActor.principalId ?? null,
      actorHandle: auditActor.handle ?? null,
      payload: { serviceId: svc.id, slug: svc.slug },
    }).catch(() => undefined);
    await auditService.record({
      action: 'tool.connector.refresh',
      actor: auditActor,
      resourceType: 'service',
      resourceId: svc.id,
      metadata: { serviceId: svc.id, slug: svc.slug },
    });
    return { serviceId: svc.id, slug: svc.slug, syncRequested: true };
  }

  async listTools(
    actor: AuthorizationActor,
    filters: {
      origin?: 'builtin_operation' | 'connector_unit';
      area?: ToolArea;
      effect?: 'read' | 'change' | 'session';
      service?: string;
      skill?: string;
      enabled?: boolean;
      q?: string;
    } = {},
    queryable: Queryable = pool,
    options: { includeAreaMembers?: boolean; isAdminSession?: boolean } = {},
  ): Promise<{ builtins: BuiltinToolEntry[]; connectors: ConnectorToolEntry[]; areas: AreaAudienceEntry[]; viewerCanAddTools: boolean }> {
    const isAdminViewer = Boolean(options.isAdminSession || actor.scopes?.includes(ROOT_SCOPE));
    const isToolManager = actor.principalId ? await this.isToolManagerMember(queryable, actor.principalId) : false;
    const viewerCanAddTools = isAdminViewer || isToolManager;
    const links = await this.readableSkillLinksFor(actor, queryable) as Array<SkillToolLinkRecord & { skillName: string }>;
    const linksByBuiltin = new Map<string, LinkedSkillSummary[]>();
    const linksByUnit = new Map<string, LinkedSkillSummary[]>();
    for (const link of links) {
      const summary: LinkedSkillSummary = {
        linkId: link.id,
        skillId: link.skillId,
        skillName: link.skillName,
        relationNote: link.relationNote,
        createdAt: link.createdAt,
      };
      if (link.builtinName) {
        linksByBuiltin.set(link.builtinName, [...(linksByBuiltin.get(link.builtinName) ?? []), summary]);
      } else if (link.serviceId && link.unitRef) {
        const key = `${lower(link.serviceId)}:${link.unitRef}`;
        linksByUnit.set(key, [...(linksByUnit.get(key) ?? []), summary]);
      }
    }

    const qNorm = filters.q ? filters.q.trim().toLowerCase() : null;
    const skillNorm = filters.skill ? filters.skill.trim().toLowerCase() : null;
    const serviceNorm = filters.service ? filters.service.trim().toLowerCase() : null;
    const areaFilter = filters.area ?? null;
    const effectFilter = filters.effect ?? null;

    const areas = await this.listAreaAudiences(actor, Boolean(options.includeAreaMembers), queryable);
    const areaMap = new Map(areas.map((a) => [a.area, a]));

    let builtins: BuiltinToolEntry[] = [];
    if (!filters.origin || filters.origin === 'builtin_operation') {
      if (!serviceNorm && filters.enabled !== false) {
        builtins = getMcpToolsMeta()
          .map((meta): BuiltinToolEntry => {
            const hm = getBuiltinToolHumanMetadata(meta.name);
            const area: ToolArea = hm?.area ?? 'rest';
            const areaRow = areaMap.get(area);
            return {
              origin: 'builtin_operation',
              id: meta.name,
              name: meta.name,
              description: meta.description,
              area,
              humanTitle: hm?.humanTitle ?? meta.name,
              humanSummary: hm?.humanSummary ?? meta.description.slice(0, 140),
              humanLongDescription: hm?.humanLongDescription ?? meta.description,
              permissionLabel: hm?.permissionLabel ?? (meta.requiredScope ?? 'No extra permission'),
              cliExample: hm?.cliExample ?? `relayhall ${meta.name}`,
              mcpExample: hm?.mcpExample ?? JSON.stringify({ name: meta.name, arguments: {} }, null, 2),
              audienceMode: areaRow?.audienceMode ?? 'everyone',
              audienceAllowed: meta.name === 'relayhall_principal_whoami' ? true : (areaRow?.allowedForMe ?? true),
              plane: meta.plane,
              effect: meta.effect,
              requiredScope: meta.requiredScope,
              inputSchema: meta.inputSchema,
              isEnabled: true,
              linkedSkills: linksByBuiltin.get(meta.name) ?? [],
            };
          })
          .filter((entry) => {
            if (areaFilter && entry.area !== areaFilter) return false;
            if (effectFilter && entry.effect !== effectFilter) return false;
            if (qNorm) {
              const skillText = entry.linkedSkills.map((s) => s.skillName).join(' ');
              const hay = `${entry.name} ${entry.humanTitle} ${entry.humanSummary} ${entry.humanLongDescription} ${entry.description} ${entry.permissionLabel} ${entry.requiredScope ?? ''} ${skillText}`.toLowerCase();
              if (!hay.includes(qNorm)) return false;
            }
            if (skillNorm && !entry.linkedSkills.some((s) => lower(s.skillId) === skillNorm || lower(s.skillName) === skillNorm)) {
              return false;
            }
            return true;
          });
      }
    }

    let connectors: ConnectorToolEntry[] = [];
    if (!filters.origin || filters.origin === 'connector_unit') {
      const svcRes = await queryable.query(
        `SELECT se.id, se.slug, se.name, se.description, se.status, se.visibility_tier,
                se.current_descriptor_version,
                COALESCE(cts.is_enabled, FALSE) AS is_enabled,
                COALESCE(cts.audience_mode, 'restricted') AS audience_mode,
                (cts.service_id IS NOT NULL) AS has_settings_row,
                cts.owner_principal_id,
                cts.revision,
                (SELECT COUNT(*)::int FROM connector_tool_shares cs WHERE cs.service_id = se.id) AS share_count,
                sdv.descriptor
           FROM services se
           LEFT JOIN connector_tool_settings cts ON cts.service_id = se.id
           LEFT JOIN service_descriptor_versions sdv
                  ON sdv.service_id = se.id AND sdv.version = se.current_descriptor_version
          WHERE se.kind = 'connector'
            AND se.status <> 'retired'
          ORDER BY se.name ASC, se.id ASC`,
      );
      const visibleIds = await this.visibleConnectorServiceIds(
        actor,
        svcRes.rows.map((r) => String(r.id)),
        queryable,
      );
      for (const r of svcRes.rows) {
        const sid = lower(String(r.id));
        if (!visibleIds.has(sid)) continue;
        const slug = String(r.slug);
        if (serviceNorm && sid !== serviceNorm && lower(slug) !== serviceNorm) continue;
        const isEnabled = Boolean(r.is_enabled);
        if (filters.enabled !== undefined && isEnabled !== filters.enabled) continue;

        const desc = (r.descriptor ?? {}) as { units?: DescriptorUnit[]; tools?: DescriptorTool[] };
        const rawUnits: DescriptorUnit[] = Array.isArray(desc.units) ? desc.units : [];
        const rawLegacyTools: DescriptorTool[] = Array.isArray(desc.tools) ? desc.tools : [];

        const units: ConnectorUnitView[] = rawUnits
          .map((u): ConnectorUnitView => {
            const unitArea: ToolArea = isToolArea(u.area) ? u.area : 'rest';
            const cliExample = `relayhall create ${JSON.stringify(`Run ${u.title}`)} --service ${slug} --unit ${u.unitRef}`;
            const mcpExample = JSON.stringify({
              name: 'relayhall_task_create',
              arguments: {
                title: `Run ${u.title}`,
                idempotencyKey: `run-${slug}-${u.unitRef}-001`,
                executionProfile: {
                  serviceId: String(r.id),
                  descriptorVersion: r.current_descriptor_version === null ? 1 : Number(r.current_descriptor_version),
                  unitRef: u.unitRef,
                  options: {},
                },
              },
            }, null, 2);
            return {
              unitRef: u.unitRef,
              kind: u.kind,
              title: u.title,
              summary: u.summary ?? null,
              area: unitArea,
              description: u.description ?? null,
              version: u.version ?? null,
              tags: u.tags ?? [],
              roles: u.roles ?? ['implementer'],
              inputs: u.inputs ?? [],
              schemaOrigin: u.schemaOrigin ?? 'declared',
              cliExample,
              mcpExample,
              linkedSkills: linksByUnit.get(`${sid}:${u.unitRef}`) ?? [],
            };
          })
          .filter((u) => {
            if (areaFilter && u.area !== areaFilter) return false;
            if (effectFilter && effectFilter !== 'change') return false;
            if (qNorm) {
              const skillText = u.linkedSkills.map((s) => s.skillName).join(' ');
              const hay = `${slug} ${r.name} ${u.unitRef} ${u.title} ${u.summary ?? ''} ${u.description ?? ''} ${skillText}`.toLowerCase();
              if (!hay.includes(qNorm)) return false;
            }
            if (skillNorm && !u.linkedSkills.some((s) => lower(s.skillId) === skillNorm || lower(s.skillName) === skillNorm)) {
              return false;
            }
            return true;
          });

        if ((qNorm || skillNorm || areaFilter || effectFilter) && units.length === 0) {
          if (areaFilter && areaFilter !== 'rest') continue;
          if (effectFilter && effectFilter !== 'change') continue;
          const svcHay = `${slug} ${r.name} ${r.description ?? ''}`.toLowerCase();
          if (skillNorm || (qNorm && !svcHay.includes(qNorm))) continue;
        }

        const audienceMode = r.audience_mode === 'everyone' ? 'everyone' : 'restricted';
        const ownerPid = r.owner_principal_id ? String(r.owner_principal_id) : null;
        const sharedWithMe = await this.isConnectorSharedWithActor(queryable, actor, String(r.id), audienceMode, ownerPid);
        const canManageShares = viewerCanAddTools
          || (ownerPid ? await this.canManageConnectorShares(queryable, actor, ownerPid, isAdminViewer) : false);

        connectors.push({
          origin: 'connector_unit',
          serviceId: String(r.id),
          slug,
          name: String(r.name),
          description: String(r.description ?? ''),
          status: String(r.status),
          visibilityTier: String(r.visibility_tier ?? 'assigned-only'),
          currentDescriptorVersion: r.current_descriptor_version === null ? null : Number(r.current_descriptor_version),
          isEnabled,
          hasSettingsRow: Boolean(r.has_settings_row),
          ownerPrincipalId: ownerPid,
          revision: r.revision ? String(r.revision) : null,
          audienceMode,
          sharedWithMe,
          shareCount: Number(r.share_count ?? 0),
          canManageShares,
          units,
          legacyListedTools: rawLegacyTools.map((t) => ({
            name: t.name,
            description: t.description ?? null,
            status: 'listed_not_runnable',
          })),
        });
      }
    }

    return { builtins, connectors, areas, viewerCanAddTools };
  }

  async getTool(
    actor: AuthorizationActor,
    idOrSlug: string,
    queryable: Queryable = pool,
    options: { isAdminSession?: boolean } = {},
  ): Promise<
    | { origin: 'builtin_operation'; tool: BuiltinToolEntry }
    | { origin: 'connector_unit'; connector: ConnectorToolEntry; unit?: ConnectorUnitView }
  > {
    const trimmed = typeof idOrSlug === 'string' ? idOrSlug.trim() : '';
    if (!trimmed) throw new ToolRegistryError(404, 'TOOL_NOT_FOUND', 'Tool not found');

    if (BUILTIN_NAME_PATTERN.test(trimmed)) {
      const listed = await this.listTools(actor, { origin: 'builtin_operation' }, queryable, options);
      const found = listed.builtins.find((b) => b.name === trimmed);
      if (!found) throw new ToolRegistryError(404, 'TOOL_NOT_FOUND', 'Tool not found');
      return { origin: 'builtin_operation', tool: found };
    }

    let serviceRef = trimmed;
    let unitRef: string | null = null;
    if (trimmed.startsWith('connector:')) {
      const rest = trimmed.slice('connector:'.length);
      const idx = rest.indexOf(':');
      if (idx > 0) {
        serviceRef = rest.slice(0, idx);
        unitRef = rest.slice(idx + 1);
      } else {
        serviceRef = rest;
      }
    }

    const listed = await this.listTools(actor, { origin: 'connector_unit', service: serviceRef }, queryable, options);
    const connector = listed.connectors[0];
    if (!connector) {
      throw new ToolRegistryError(404, 'TOOL_NOT_FOUND', 'Tool not found');
    }
    if (unitRef !== null) {
      const unit = connector.units.find((u) => u.unitRef === unitRef);
      if (!unit) throw new ToolRegistryError(404, 'TOOL_NOT_FOUND', 'Tool unit not found');
      return { origin: 'connector_unit', connector, unit };
    }
    return { origin: 'connector_unit', connector };
  }

  async validateConnectorOwnerValue(ownerPrincipalId: string | null, queryable: Queryable = pool): Promise<string | null> {
    if (ownerPrincipalId === null) return null;
    if (typeof ownerPrincipalId !== 'string' || !UUID_PATTERN.test(ownerPrincipalId)) {
      throw new ToolRegistryError(422, 'INVALID_TOOL_OWNER', 'ownerPrincipalId must be a valid principal UUID or null');
    }
    const id = lower(ownerPrincipalId);
    const res = await queryable.query(
      `SELECT p.kind, p.status, p.parent_principal_id, p.legacy_identity,
              EXISTS (SELECT 1 FROM groups g WHERE g.id = p.id) AS has_group
         FROM principals p
        WHERE p.id = $1::uuid`,
      [id],
    );
    const row = res.rows[0];
    const ok = row
      && row.status === 'active'
      && ((row.kind === 'human' && !row.parent_principal_id && !row.legacy_identity)
          || (row.kind === 'group' && row.has_group === true));
    if (!ok) {
      throw new ToolRegistryError(
        422,
        'INVALID_TOOL_OWNER',
        'A Connector tool owner must be an active person Account or an active Group principal',
      );
    }
    return id;
  }

  async validateManagerGroupValue(groupId: string | null, queryable: Queryable = pool): Promise<string | null> {
    if (groupId === null) return null;
    if (typeof groupId !== 'string' || !UUID_PATTERN.test(groupId)) {
      throw new ToolRegistryError(422, 'INVALID_MANAGER_GROUP', 'managerGroupPrincipalId must be a valid Group UUID or null');
    }
    const id = lower(groupId);
    const res = await queryable.query(
      `SELECT p.kind, p.status, g.identity_provider_id, g.external_group_ref
         FROM principals p
         LEFT JOIN groups g ON g.id = p.id
        WHERE p.id = $1::uuid`,
      [id],
    );
    const row = res.rows[0];
    if (!row || row.kind !== 'group') {
      throw new ToolRegistryError(422, 'INVALID_MANAGER_GROUP', 'Tool Managers Group must reference a Group principal');
    }
    if (row.status !== 'active') {
      throw new ToolRegistryError(422, 'INVALID_MANAGER_GROUP', 'Tool Managers Group must reference an active Group principal');
    }
    if (row.identity_provider_id !== null || row.external_group_ref !== null) {
      throw new ToolRegistryError(
        422,
        'INVALID_MANAGER_GROUP',
        'Tool Managers Group must reference an active local-only Group principal (directory-bound SSO groups are not admitted)',
      );
    }
    return id;
  }

  async setConnectorEnabledWithin(
    client: PoolClient,
    serviceId: string,
    enabled: boolean,
    actor: AuditActor,
    evidence: ToolMutationEvidence,
  ): Promise<ConnectorToolSettingsRecord> {
    const svc = await this.resolveConnectorService(serviceId, client, true);
    const curRes = await client.query(
      'SELECT is_enabled, owner_principal_id FROM connector_tool_settings WHERE service_id = $1::uuid FOR UPDATE',
      [svc.id],
    );
    const curEnabled = curRes.rows[0] ? Boolean(curRes.rows[0].is_enabled) : false;
    if (curEnabled === enabled) {
      throw new ToolRegistryError(
        409,
        enabled ? 'ALREADY_ENABLED' : 'ALREADY_DISABLED',
        `Connector '${svc.slug}' tool dispatch is already ${enabled ? 'enabled' : 'disabled'}`,
      );
    }

    const up = await client.query(
      `INSERT INTO connector_tool_settings (service_id, is_enabled, updated_by_principal_id)
       VALUES ($1::uuid, $2, $3)
       ON CONFLICT (service_id) DO UPDATE
          SET is_enabled = EXCLUDED.is_enabled,
              revision = gen_random_uuid(),
              updated_by_principal_id = EXCLUDED.updated_by_principal_id,
              updated_at = NOW()
       RETURNING service_id, is_enabled, COALESCE(audience_mode, 'restricted') AS audience_mode, owner_principal_id, revision, updated_by_principal_id, updated_at`,
      [svc.id, enabled, actor.principalId ?? null],
    );
    const row = up.rows[0];
    await auditService.record({
      action: enabled ? 'tool.connector.enable' : 'tool.connector.disable',
      actor,
      resourceType: 'service',
      resourceId: svc.id,
      metadata: {
        serviceId: svc.id,
        slug: svc.slug,
        previousIsEnabled: curEnabled,
        isEnabled: enabled,
        seam: evidence.seam,
        ...(evidence.stepUp ? { stepUpTokenId: evidence.stepUp.tokenId, stepUpMethod: evidence.stepUp.method } : {}),
        ...(evidence.approvalId ? { approvalId: evidence.approvalId } : {}),
        ...(evidence.deciderStanding ? { deciderStanding: evidence.deciderStanding } : {}),
      },
    }, client);

    return {
      serviceId: svc.id,
      slug: svc.slug,
      name: svc.name,
      isEnabled: Boolean(row.is_enabled),
      audienceMode: row.audience_mode === 'everyone' ? 'everyone' : 'restricted',
      hasSettingsRow: true,
      ownerPrincipalId: row.owner_principal_id ? String(row.owner_principal_id) : null,
      revision: String(row.revision),
      updatedByPrincipalId: row.updated_by_principal_id ? String(row.updated_by_principal_id) : null,
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  async setConnectorOwnerWithin(
    client: PoolClient,
    serviceId: string,
    ownerPrincipalId: string | null,
    actor: AuditActor,
    evidence: ToolMutationEvidence,
  ): Promise<ConnectorToolSettingsRecord> {
    const svc = await this.resolveConnectorService(serviceId, client, true);
    const nextOwner = await this.validateConnectorOwnerValue(ownerPrincipalId, client);
    const curRes = await client.query(
      'SELECT is_enabled, owner_principal_id FROM connector_tool_settings WHERE service_id = $1::uuid FOR UPDATE',
      [svc.id],
    );
    const curOwner = curRes.rows[0]?.owner_principal_id ? lower(String(curRes.rows[0].owner_principal_id)) : null;
    if (curOwner === nextOwner) {
      throw new ToolRegistryError(409, 'ALREADY_HELD', `Connector '${svc.slug}' already holds that tool owner`);
    }

    const up = await client.query(
      `INSERT INTO connector_tool_settings (service_id, is_enabled, owner_principal_id, updated_by_principal_id)
       VALUES ($1::uuid, FALSE, $2, $3)
       ON CONFLICT (service_id) DO UPDATE
          SET owner_principal_id = EXCLUDED.owner_principal_id,
              revision = gen_random_uuid(),
              updated_by_principal_id = EXCLUDED.updated_by_principal_id,
              updated_at = NOW()
       RETURNING service_id, is_enabled, COALESCE(audience_mode, 'restricted') AS audience_mode, owner_principal_id, revision, updated_by_principal_id, updated_at`,
      [svc.id, nextOwner, actor.principalId ?? null],
    );
    const row = up.rows[0];
    await auditService.record({
      action: 'tool.connector.owner',
      actor,
      resourceType: 'service',
      resourceId: svc.id,
      metadata: {
        serviceId: svc.id,
        slug: svc.slug,
        previousOwnerPrincipalId: curOwner,
        ownerPrincipalId: nextOwner,
        seam: evidence.seam,
        ...(evidence.stepUp ? { stepUpTokenId: evidence.stepUp.tokenId, stepUpMethod: evidence.stepUp.method } : {}),
        ...(evidence.approvalId ? { approvalId: evidence.approvalId } : {}),
        ...(evidence.deciderStanding ? { deciderStanding: evidence.deciderStanding } : {}),
      },
    }, client);

    return {
      serviceId: svc.id,
      slug: svc.slug,
      name: svc.name,
      isEnabled: Boolean(row.is_enabled),
      audienceMode: row.audience_mode === 'everyone' ? 'everyone' : 'restricted',
      hasSettingsRow: true,
      ownerPrincipalId: row.owner_principal_id ? String(row.owner_principal_id) : null,
      revision: String(row.revision),
      updatedByPrincipalId: row.updated_by_principal_id ? String(row.updated_by_principal_id) : null,
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  async setManagerGroupWithin(
    client: PoolClient,
    managerGroupPrincipalId: string | null,
    actor: AuditActor,
    evidence: ToolMutationEvidence,
  ): Promise<ToolRegistrySettingsRecord> {
    const nextGroup = await this.validateManagerGroupValue(managerGroupPrincipalId, client);
    await client.query('INSERT INTO tool_registry_settings (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING');
    const curRes = await client.query(
      'SELECT manager_group_principal_id FROM tool_registry_settings WHERE id = TRUE FOR UPDATE',
    );
    const curGroup = curRes.rows[0]?.manager_group_principal_id
      ? lower(String(curRes.rows[0].manager_group_principal_id))
      : null;
    if (curGroup === nextGroup) {
      throw new ToolRegistryError(409, 'ALREADY_HELD', 'Tool Managers Group already holds that value');
    }

    await client.query(
      `UPDATE tool_registry_settings
          SET manager_group_principal_id = $1,
              revision = gen_random_uuid(),
              updated_by_principal_id = $2,
              updated_at = NOW()
        WHERE id = TRUE`,
      [nextGroup, actor.principalId ?? null],
    );
    await auditService.record({
      action: 'tool.manager_group.set',
      actor,
      resourceType: 'service',
      resourceId: 'tool-registry-settings',
      metadata: {
        previousManagerGroupPrincipalId: curGroup,
        managerGroupPrincipalId: nextGroup,
        seam: evidence.seam,
        ...(evidence.stepUp ? { stepUpTokenId: evidence.stepUp.tokenId, stepUpMethod: evidence.stepUp.method } : {}),
        ...(evidence.approvalId ? { approvalId: evidence.approvalId } : {}),
        ...(evidence.deciderStanding ? { deciderStanding: evidence.deciderStanding } : {}),
      },
    }, client);

    return this.getManagerGroupSettings(client);
  }

  private async resolveSkillForWrite(actor: AuthorizationActor, skillIdOrName: string): Promise<{ id: string; name: string }> {
    const trimmed = typeof skillIdOrName === 'string' ? skillIdOrName.trim() : '';
    if (!trimmed) throw new ToolRegistryError(404, 'SKILL_NOT_FOUND', 'Skill not found');
    const byId = UUID_PATTERN.test(trimmed);
    const res = await pool.query(
      `SELECT id, name FROM skills WHERE ${byId ? 'id = $1::uuid' : 'name = $1'}`,
      [trimmed],
    );
    if (res.rows.length === 0) {
      throw new ToolRegistryError(404, 'SKILL_NOT_FOUND', 'Skill not found');
    }
    const skillId = String(res.rows[0].id);
    const skillName = String(res.rows[0].name);
    const point = await authorizationRepository.authorizePoint(actor, 'skill', skillId, 'write');
    if (!point.exists || point.concealed) {
      throw new ToolRegistryError(404, 'SKILL_NOT_FOUND', 'Skill not found');
    }
    if (!point.allowed) {
      throw new ToolRegistryError(403, 'FORBIDDEN', 'Skill write or owner authority required');
    }
    return { id: skillId, name: skillName };
  }

  async linkSkillToConnectorUnit(
    actor: AuthorizationActor,
    auditActor: AuditActor,
    serviceIdOrSlug: string,
    unitRef: string,
    skillIdOrName: string,
    relationNote?: string | null,
  ): Promise<SkillToolLinkRecord> {
    if (typeof unitRef !== 'string' || !UNIT_REF_PATTERN.test(unitRef)) {
      throw new ToolRegistryError(422, 'INVALID_UNIT_REF', 'unitRef is invalid');
    }
    const skill = await this.resolveSkillForWrite(actor, skillIdOrName);
    const svc = await this.resolveConnectorService(serviceIdOrSlug);
    const svcPoint = await authorizationRepository.authorizePoint(actor, 'service', svc.id, 'read');
    if (!svcPoint.exists || !svcPoint.allowed || !(await this.connectorVisibilityTierAllowed(actor, [svc.id])).has(lower(svc.id))) {
      throw new ToolRegistryError(404, 'SERVICE_NOT_FOUND', 'Connector service not found');
    }
    if (svc.currentDescriptorVersion === null) {
      throw new ToolRegistryError(422, 'UNIT_NOT_IN_DESCRIPTOR', 'Connector has no current descriptor');
    }
    const descRes = await pool.query(
      'SELECT descriptor FROM service_descriptor_versions WHERE service_id = $1::uuid AND version = $2',
      [svc.id, svc.currentDescriptorVersion],
    );
    const units: DescriptorUnit[] = Array.isArray(descRes.rows[0]?.descriptor?.units) ? descRes.rows[0].descriptor.units : [];
    if (!units.some((u) => u.unitRef === unitRef)) {
      throw new ToolRegistryError(422, 'UNIT_NOT_IN_DESCRIPTOR', `Unit '${unitRef}' is not declared in current descriptor`);
    }
    const note = typeof relationNote === 'string' && relationNote.trim() ? relationNote.trim().slice(0, 512) : null;
    const inserted = await pool.query(
      `INSERT INTO skill_tool_links (skill_id, service_id, unit_ref, relation_note, created_by_principal_id)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5)
       ON CONFLICT (skill_id, service_id, unit_ref) WHERE service_id IS NOT NULL
       DO UPDATE SET relation_note = COALESCE(EXCLUDED.relation_note, skill_tool_links.relation_note)
       RETURNING id, skill_id, service_id, unit_ref, builtin_name, relation_note, created_by_principal_id, created_at`,
      [skill.id, svc.id, unitRef, note, auditActor.principalId ?? null],
    );
    const row = inserted.rows[0];
    await auditService.record({
      action: 'tool.skill.link',
      actor: auditActor,
      resourceType: 'skill',
      resourceId: skill.id,
      metadata: { skillId: skill.id, serviceId: svc.id, unitRef, linkId: String(row.id) },
    });
    return {
      id: String(row.id),
      skillId: String(row.skill_id),
      serviceId: String(row.service_id),
      unitRef: String(row.unit_ref),
      builtinName: null,
      relationNote: row.relation_note ? String(row.relation_note) : null,
      createdByPrincipalId: row.created_by_principal_id ? String(row.created_by_principal_id) : null,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  async unlinkSkillFromConnectorUnit(
    actor: AuthorizationActor,
    auditActor: AuditActor,
    serviceIdOrSlug: string,
    unitRef: string,
    skillIdOrName: string,
  ): Promise<void> {
    const skill = await this.resolveSkillForWrite(actor, skillIdOrName);
    const svc = await this.resolveConnectorService(serviceIdOrSlug);
    const svcPoint = await authorizationRepository.authorizePoint(actor, 'service', svc.id, 'read');
    if (!svcPoint.exists || !svcPoint.allowed || !(await this.connectorVisibilityTierAllowed(actor, [svc.id])).has(lower(svc.id))) {
      throw new ToolRegistryError(404, 'SERVICE_NOT_FOUND', 'Connector service not found');
    }
    const del = await pool.query(
      'DELETE FROM skill_tool_links WHERE skill_id = $1::uuid AND service_id = $2::uuid AND unit_ref = $3 RETURNING id',
      [skill.id, svc.id, unitRef],
    );
    if (del.rows.length === 0) {
      throw new ToolRegistryError(404, 'SKILL_TOOL_LINK_NOT_FOUND', 'Skill-to-tool link not found');
    }
    await auditService.record({
      action: 'tool.skill.unlink',
      actor: auditActor,
      resourceType: 'skill',
      resourceId: skill.id,
      metadata: { skillId: skill.id, serviceId: svc.id, unitRef, linkId: String(del.rows[0].id) },
    });
  }

  async linkSkillToBuiltin(
    actor: AuthorizationActor,
    auditActor: AuditActor,
    builtinName: string,
    skillIdOrName: string,
    relationNote?: string | null,
  ): Promise<SkillToolLinkRecord> {
    if (typeof builtinName !== 'string' || !BUILTIN_NAME_PATTERN.test(builtinName)) {
      throw new ToolRegistryError(404, 'TOOL_NOT_FOUND', 'Built-in tool not found');
    }
    const exists = getMcpToolsMeta().some((t) => t.name === builtinName);
    if (!exists) {
      throw new ToolRegistryError(404, 'TOOL_NOT_FOUND', 'Built-in tool not found');
    }
    const skill = await this.resolveSkillForWrite(actor, skillIdOrName);
    const note = typeof relationNote === 'string' && relationNote.trim() ? relationNote.trim().slice(0, 512) : null;
    const inserted = await pool.query(
      `INSERT INTO skill_tool_links (skill_id, builtin_name, relation_note, created_by_principal_id)
       VALUES ($1::uuid, $2, $3, $4)
       ON CONFLICT (skill_id, builtin_name) WHERE builtin_name IS NOT NULL
       DO UPDATE SET relation_note = COALESCE(EXCLUDED.relation_note, skill_tool_links.relation_note)
       RETURNING id, skill_id, service_id, unit_ref, builtin_name, relation_note, created_by_principal_id, created_at`,
      [skill.id, builtinName, note, auditActor.principalId ?? null],
    );
    const row = inserted.rows[0];
    await auditService.record({
      action: 'tool.skill.link',
      actor: auditActor,
      resourceType: 'skill',
      resourceId: skill.id,
      metadata: { skillId: skill.id, builtinName, linkId: String(row.id) },
    });
    return {
      id: String(row.id),
      skillId: String(row.skill_id),
      serviceId: null,
      unitRef: null,
      builtinName: String(row.builtin_name),
      relationNote: row.relation_note ? String(row.relation_note) : null,
      createdByPrincipalId: row.created_by_principal_id ? String(row.created_by_principal_id) : null,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  async unlinkSkillFromBuiltin(
    actor: AuthorizationActor,
    auditActor: AuditActor,
    builtinName: string,
    skillIdOrName: string,
  ): Promise<void> {
    if (typeof builtinName !== 'string' || !BUILTIN_NAME_PATTERN.test(builtinName)) {
      throw new ToolRegistryError(404, 'TOOL_NOT_FOUND', 'Built-in tool not found');
    }
    const exists = getMcpToolsMeta().some((t) => t.name === builtinName);
    if (!exists) {
      throw new ToolRegistryError(404, 'TOOL_NOT_FOUND', 'Built-in tool not found');
    }
    const skill = await this.resolveSkillForWrite(actor, skillIdOrName);
    const del = await pool.query(
      'DELETE FROM skill_tool_links WHERE skill_id = $1::uuid AND builtin_name = $2 RETURNING id',
      [skill.id, builtinName],
    );
    if (del.rows.length === 0) {
      throw new ToolRegistryError(404, 'SKILL_TOOL_LINK_NOT_FOUND', 'Skill-to-tool link not found');
    }
    await auditService.record({
      action: 'tool.skill.unlink',
      actor: auditActor,
      resourceType: 'skill',
      resourceId: skill.id,
      metadata: { skillId: skill.id, builtinName, linkId: String(del.rows[0].id) },
    });
  }

  /**
   * Unit-dispatch gate (`F9 v1.5` §5.2, `E1033` Q5, `E1053`):
   * Enforces `COALESCE(cts.is_enabled, FALSE) = TRUE`, `services.status = 'published'`,
   * caller `(tool:use OR tool_owner OR service:invoke/use)` + `services:invoke`, and `unitRef` in `current_descriptor_version`.
   *
   * NEVER called on `TaskManagerDB.claimTask` or `TaskOrchestrationService.claimReadyTask`.
   */
  async assertConnectorRunnable(
    queryable: Queryable,
    actor: AuthorizationActor | null,
    serviceId: string,
    unitRef: string,
  ): Promise<void> {
    const res = await queryable.query(
      `SELECT se.id, se.slug, se.status, se.current_descriptor_version,
              COALESCE(cts.is_enabled, FALSE) AS is_enabled,
              COALESCE(cts.audience_mode, 'restricted') AS audience_mode,
              cts.owner_principal_id::text AS owner_principal_id,
              sdv.descriptor AS current_descriptor
         FROM services se
         LEFT JOIN connector_tool_settings cts ON cts.service_id = se.id
         LEFT JOIN service_descriptor_versions sdv
                ON sdv.service_id = se.id AND sdv.version = se.current_descriptor_version
        WHERE se.id = $1::uuid AND se.kind = 'connector'`,
      [serviceId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new ToolRegistryError(404, 'SERVICE_NOT_FOUND', 'Connector service not found');
    }
    if (row.is_enabled !== true) {
      throw new ToolRegistryError(
        403,
        'CONNECTOR_TOOL_DISABLED',
        `Connector '${row.slug}' unit dispatch is disabled`,
      );
    }
    if (row.status !== 'published') {
      throw new ToolRegistryError(
        409,
        'SERVICE_NOT_PUBLISHED',
        `Connector '${row.slug}' must be published before dispatching units`,
      );
    }
    if (actor) {
      const sharedOk = await this.isConnectorSharedWithActor(
        queryable,
        actor,
        serviceId,
        String(row.audience_mode ?? 'restricted'),
        row.owner_principal_id ? String(row.owner_principal_id) : null,
      );
      if (!sharedOk) {
        throw new ToolRegistryError(
          403,
          'CONNECTOR_TOOL_NOT_SHARED',
          `Installed tool '${row.slug}' is not shared with your account`,
        );
      }
      const [toolUse, toolWrite, serviceInvoke, serviceUse] = await Promise.all([
        authorizationRepository.authorizedIds(actor, 'tool', [serviceId], 'use', queryable),
        authorizationRepository.authorizedIds(actor, 'tool', [serviceId], 'write', queryable),
        authorizationRepository.authorizedIds(actor, 'service', [serviceId], 'invoke', queryable),
        authorizationRepository.authorizedIds(actor, 'service', [serviceId], 'use', queryable),
      ]);
      const hasUsableGrantOrOwner = toolUse.has(serviceId) || toolWrite.has(serviceId) || serviceInvoke.has(serviceId) || serviceUse.has(serviceId);
      const hasInvokeScope = scopesSatisfy(actor.scopes, 'services:invoke');
      if (!hasUsableGrantOrOwner || !hasInvokeScope) {
        throw new ToolRegistryError(
          403,
          'TOOL_ACCESS_DENIED',
          `Caller lacks usable grant/ownership or services:invoke to dispatch units on '${row.slug}'`,
        );
      }
    }
    const units: DescriptorUnit[] = Array.isArray(row.current_descriptor?.units)
      ? row.current_descriptor.units
      : [];
    if (!units.some((u) => u && u.unitRef === unitRef)) {
      throw new ToolRegistryError(
        422,
        'UNIT_NOT_IN_DESCRIPTOR',
        `Unit '${unitRef}' is not declared in '${row.slug}' current descriptor`,
      );
    }
  }
}

export const toolRegistryService = new ToolRegistryService();
