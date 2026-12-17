/**
 * ConnectorClientStateService — E1324 §4, §7.1, §14 (slice LC-L5).
 *
 * Stores advisory §7.1 per-component client-state reports submitted by a
 * connector under its own token, serves owner/admin visibility reads with
 * structural concealment, and derives §4 install/configure defaults from the
 * connector's registered service row + latest capability descriptor.
 *
 * Advisory only (§7.1): reported versions and component states never grant or
 * widen identity, grants, or route authority.
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { RequestFaultError } from '../utils/httpErrors';
import { feedEventService } from './FeedEventService';
import { resolveConnectorHumanOwnerRoot } from './InvokerDisclosureChangeTargets';
import type { AuditActor } from './AuditService';
import {
  CONVENTION_EFFORT_KEY,
  CONVENTION_MODEL_KEY,
  DESCRIPTOR_MODEL_NAME_RE,
  SEVEN_EFFORT_LEVELS,
  type DescriptorOption,
  type ServiceDescriptor,
} from '../utils/serviceDescriptor';

export const CLIENT_STATE_SCHEMA = 'rh.connector-client-state/1';
export const CONNECTOR_SETUP_SCHEMA = 'rh.connector-setup/1';
export const CLIENT_UPDATED_FEED_EVENT = 'service.client_updated' as const;

export const CLIENT_STATE_COMPONENTS = [
  'mcpProxy',
  'harnessMcpEntry',
  'connectionSkill',
  'sessionHook',
  'collector',
  'otlpRelay',
  'wakeRing',
] as const;
export type ClientStateComponent = (typeof CLIENT_STATE_COMPONENTS)[number];

export const CLIENT_COMPONENT_STATUSES = ['on', 'off', 'not_supported'] as const;
export type ClientComponentStatus = (typeof CLIENT_COMPONENT_STATUSES)[number];

const COMPONENT_SET = new Set<string>(CLIENT_STATE_COMPONENTS);
const STATUS_SET = new Set<string>(CLIENT_COMPONENT_STATUSES);
const SHA256_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_SHAPED_RE = /\brh_[a-z]+_[A-Za-z0-9]{6,64}\.[A-Za-z0-9_-]{20,128}\b/;

const TOP_LEVEL_FIELDS = new Set([
  'schemaVersion',
  'connectorName',
  'board',
  'boardId',
  'trustRoot',
  'harness',
  'installedVersion',
  'sourceDigest',
  'runtimeName',
  'runtimeVersion',
  'runtimeDigest',
  'platform',
  'architecture',
  'components',
  'discoveredCapabilities',
]);

const CAPABILITY_FIELDS = new Set(['models', 'efforts', 'harness']);
const MAX_DISCOVERED_MODELS = 200;
const EFFORT_LEVEL_SET = new Set<string>(SEVEN_EFFORT_LEVELS);

const COMPONENT_FIELDS = new Set([
  'installedVersion',
  'sourceDigest',
  'runtimeName',
  'runtimeVersion',
  'runtimeDigest',
  'platform',
  'architecture',
  'status',
  'reason',
  'version',
  'digest',
]);

export interface StoredClientComponent {
  component: ClientStateComponent;
  harness: string | null;
  installedVersion: string;
  sourceDigest: string | null;
  runtimeName: string;
  runtimeVersion: string | null;
  runtimeDigest: string | null;
  platform: string;
  architecture: string;
  status: ClientComponentStatus;
  reason: string | null;
  skillVersion: string | null;
  skillDigest: string | null;
  trustRoot: string | null;
  boardId: string | null;
  reportedAt: string;
}

const REPORTING_DEFAULTS = {
  none: { mode: 'disabled_by_policy', allowed: false, defaultOn: false },
  presence: { mode: 'off_by_default', allowed: true, defaultOn: false },
  full: { mode: 'on_by_default', allowed: true, defaultOn: true },
} as const;

export interface ConnectorSetupResponse {
  schemaVersion: typeof CONNECTOR_SETUP_SCHEMA;
  connectorPrincipalId: string;
  serviceId: string | null;
  status: string | null;
  telemetryTier: 'none' | 'presence' | 'full';
  decisionWakeEnabled: boolean;
  /** Setup advice only. Never include a bearer or a local relay endpoint. */
  telemetrySetup?: {
    transport: 'loopback';
    signal: 'metrics';
    temporality: 'delta';
    requiresConsent: true;
    command: 'relayhall connector telemetry on';
  };
  reporting: (typeof REPORTING_DEFAULTS)[keyof typeof REPORTING_DEFAULTS] & { products: string[] };
  wake: {
    supported: boolean;
    defaultAction: 'notify';
    unattendedRunsDefault: false;
  };
  hooks: {
    claudeSessionStart: boolean;
  };
}

function assertNoTokenLeak(value: string, field: string): void {
  if (TOKEN_SHAPED_RE.test(value)) {
    throw new RequestFaultError(400, 'SECRET_NOT_ALLOWED', `Field '${field}' must never carry a credential`);
  }
}

function optBoundedString(value: unknown, field: string, maxLen: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', `Field '${field}' must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) {
    throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', `Field '${field}' exceeds ${maxLen} characters`);
  }
  assertNoTokenLeak(trimmed, field);
  return trimmed;
}

function reqBoundedString(value: unknown, field: string, maxLen: number): string {
  const normalized = optBoundedString(value, field, maxLen);
  if (!normalized) {
    throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', `Field '${field}' is required`);
  }
  return normalized;
}

function optSha256(value: unknown, field: string): string | null {
  const s = optBoundedString(value, field, 64);
  if (s === null) return null;
  if (!SHA256_RE.test(s)) {
    throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', `Field '${field}' must be 64 lowercase hex characters`);
  }
  return s;
}

export interface ConnectorSetupRow {
  id: string;
  status: string;
  telemetry_tier: 'none' | 'presence' | 'full';
  decision_wake_enabled: boolean;
  descriptor: Record<string, unknown> | null;
}

interface ParsedDiscoveredCapabilities {
  models: string[];
  efforts: string[];
  harness: string | null;
}

function parseDiscoveredCapabilities(raw: unknown): ParsedDiscoveredCapabilities | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', 'discoveredCapabilities must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!CAPABILITY_FIELDS.has(key)) {
      throw new RequestFaultError(400, 'UNKNOWN_FIELD', `Unknown discoveredCapabilities field '${key}'`);
    }
  }
  if (!Array.isArray(obj.models)) {
    throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', 'discoveredCapabilities.models must be an array');
  }
  if (obj.models.length > MAX_DISCOVERED_MODELS) {
    throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', `discoveredCapabilities.models exceeds ${MAX_DISCOVERED_MODELS} entries`);
  }
  const models: string[] = [];
  const seenModels = new Set<string>();
  for (const entry of obj.models) {
    const clean = reqBoundedString(entry, 'discoveredCapabilities.models[]', 80);
    if (!DESCRIPTOR_MODEL_NAME_RE.test(clean)) {
      throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', `Invalid discovered model identifier '${clean}'`);
    }
    if (!seenModels.has(clean)) {
      seenModels.add(clean);
      models.push(clean);
    }
  }
  const efforts: string[] = [];
  const seenEfforts = new Set<string>();
  if (obj.efforts !== undefined && obj.efforts !== null) {
    if (!Array.isArray(obj.efforts)) {
      throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', 'discoveredCapabilities.efforts must be an array');
    }
    for (const entry of obj.efforts) {
      const clean = reqBoundedString(entry, 'discoveredCapabilities.efforts[]', 32);
      if (!EFFORT_LEVEL_SET.has(clean)) {
        throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', `Invalid discovered effort level '${clean}'`);
      }
      if (!seenEfforts.has(clean)) {
        seenEfforts.add(clean);
        efforts.push(clean);
      }
    }
  }
  const harness = optBoundedString(obj.harness, 'discoveredCapabilities.harness', 64);
  if (models.length === 0) return null;
  return { models, efforts, harness };
}

function mergeDiscoveredCapabilitiesIntoDescriptor(
  existing: ServiceDescriptor | null,
  capabilities: ParsedDiscoveredCapabilities,
): ServiceDescriptor {
  const base: ServiceDescriptor = existing && typeof existing === 'object'
    ? { ...existing, options: Array.isArray(existing.options) ? existing.options.map((o) => ({ ...o })) : [] }
    : { options: [] };
  const existingOptions = base.options;
  const prevModel = existingOptions.find((o) => o.key === CONVENTION_MODEL_KEY);
  const modelSet = new Set(capabilities.models);
  const prevDefault = typeof prevModel?.default === 'string' && modelSet.has(prevModel.default)
    ? prevModel.default
    : capabilities.models[0];
  const modelOption: DescriptorOption = {
    key: CONVENTION_MODEL_KEY,
    type: 'enum',
    label: prevModel?.label || 'Model',
    values: capabilities.models.map((m) => ({ value: m, label: m })),
    ...(prevDefault ? { default: prevDefault } : {}),
  };

  const nonModel: DescriptorOption[] = [];
  let hasEffort = false;
  for (const opt of existingOptions) {
    if (opt.key === CONVENTION_MODEL_KEY) continue;
    if (opt.key === CONVENTION_EFFORT_KEY || opt.key === 'reasoningEffort') {
      if (hasEffort) continue;
      hasEffort = true;
      const mergedEfforts: string[] = [];
      const seen = new Set<string>();
      for (const v of opt.values ?? []) {
        if (typeof v?.value === 'string' && EFFORT_LEVEL_SET.has(v.value) && !seen.has(v.value)) {
          seen.add(v.value);
          mergedEfforts.push(v.value);
        }
      }
      for (const e of capabilities.efforts) {
        if (!seen.has(e)) {
          seen.add(e);
          mergedEfforts.push(e);
        }
      }
      const nextEffort: DescriptorOption = {
        ...opt,
        key: CONVENTION_EFFORT_KEY,
        type: 'enum',
        label: opt.label || 'Effort',
      };
      if (mergedEfforts.length > 0) {
        nextEffort.values = mergedEfforts.map((e) => ({ value: e, label: e }));
        if (typeof nextEffort.default !== 'string' || !seen.has(nextEffort.default)) {
          nextEffort.default = seen.has('high') ? 'high' : mergedEfforts[mergedEfforts.length - 1];
        }
      }
      nonModel.push(nextEffort);
      continue;
    }
    nonModel.push(opt);
  }

  const nextOptions: DescriptorOption[] = [modelOption, ...nonModel];
  if (!hasEffort && capabilities.efforts.length > 0) {
    const defEffort = capabilities.efforts.includes('high')
      ? 'high'
      : capabilities.efforts[capabilities.efforts.length - 1];
    nextOptions.push({
      key: CONVENTION_EFFORT_KEY,
      type: 'enum',
      label: 'Effort',
      values: capabilities.efforts.map((e) => ({ value: e, label: e })),
      default: defEffort,
    });
  }
  return { ...base, options: nextOptions };
}

async function syncConnectorCapabilitiesDescriptor(
  principalId: string,
  capabilities: ParsedDiscoveredCapabilities,
  auditActor?: AuditActor | null,
): Promise<{ synced?: boolean; unchanged?: boolean; version?: number | null }> {
  const svcRes = await pool.query<{
    id: string;
    revision: string;
    current_descriptor_version: number | null;
    knowledge_query_endpoint: string | null;
    knowledge_write_endpoint: string | null;
  }>(
    `SELECT id::text AS id, revision::text AS revision, current_descriptor_version,
            knowledge_query_endpoint, knowledge_write_endpoint
       FROM services
      WHERE principal_id = $1 AND kind = 'connector' AND retired_at IS NULL
      ORDER BY created_at DESC
      LIMIT 1`,
    [principalId],
  );
  const svc = svcRes?.rows?.[0];
  if (!svc || svc.knowledge_query_endpoint || svc.knowledge_write_endpoint) {
    return {};
  }
  let existingDescriptor: ServiceDescriptor | null = null;
  if (svc.current_descriptor_version !== null && svc.current_descriptor_version !== undefined) {
    const descRes = await pool.query<{ descriptor: ServiceDescriptor }>(
      `SELECT descriptor FROM service_descriptor_versions WHERE service_id = $1 AND version = $2 LIMIT 1`,
      [svc.id, svc.current_descriptor_version],
    );
    existingDescriptor = descRes?.rows?.[0]?.descriptor ?? null;
  }
  const merged = mergeDiscoveredCapabilitiesIntoDescriptor(existingDescriptor, capabilities);
  try {
    const { serviceRegistry } = await import('./ServiceRegistry');
    const published = await serviceRegistry.publishDescriptor(
      svc.id,
      merged,
      svc.revision,
      principalId,
      {
        auditActor: auditActor ?? {
          principalId,
          handle: principalId,
          authMethod: 'principal_api_key',
        },
      },
    );
    return {
      synced: true,
      version: published.descriptorVersion.version,
    };
  } catch (err: unknown) {
    const code = (err as { code?: string; status?: number } | null)?.code;
    if (code === 'DESCRIPTOR_UNCHANGED') {
      return {
        unchanged: true,
        version: svc.current_descriptor_version,
      };
    }
    return {};
  }
}

const CONNECTOR_SETUP_QUERY = `SELECT s.id, s.status, s.telemetry_tier, s.decision_wake_enabled, d.descriptor
   FROM services s
   LEFT JOIN service_descriptor_versions d
     ON d.service_id = s.id AND d.version = s.current_descriptor_version
  WHERE s.principal_id = $1 AND s.kind = 'connector'
  ORDER BY s.created_at DESC
  LIMIT 1`;

export function buildConnectorSetupResponse(principalId: string, svc?: ConnectorSetupRow): ConnectorSetupResponse {
  const descriptorTelemetry = (svc?.descriptor && typeof svc.descriptor === 'object' && !Array.isArray(svc.descriptor))
    ? (svc.descriptor as Record<string, unknown>).telemetry as Record<string, unknown> | undefined
    : undefined;
  const rawTier = typeof descriptorTelemetry?.tier === 'string'
    ? descriptorTelemetry.tier
    : (svc?.telemetry_tier ?? 'full');
  const telemetryTier: 'none' | 'presence' | 'full' =
    rawTier === 'none' || rawTier === 'presence' || rawTier === 'full' ? rawTier : 'full';
  const rawProducts = Array.isArray(descriptorTelemetry?.products)
    ? descriptorTelemetry.products.filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length <= 64)
    : [];

  const reportingDefaults = REPORTING_DEFAULTS[telemetryTier];
  return {
    schemaVersion: CONNECTOR_SETUP_SCHEMA,
    connectorPrincipalId: principalId,
    serviceId: svc?.id ?? null,
    status: svc?.status ?? null,
    telemetryTier,
    decisionWakeEnabled: Boolean(svc?.decision_wake_enabled),
    ...(svc?.status === 'published' && reportingDefaults.allowed && rawProducts.includes('vscode') && (rawTier === 'presence' || rawTier === 'full')
      ? { telemetrySetup: {
        transport: 'loopback', signal: 'metrics', temporality: 'delta',
        requiresConsent: true, command: 'relayhall connector telemetry on',
      } as const }
      : {}),
    reporting: {
      ...reportingDefaults,
      products: rawProducts,
    },
    wake: {
      supported: true,
      defaultAction: 'notify',
      unattendedRunsDefault: false,
    },
    hooks: {
      claudeSessionStart: true,
    },
  };
}

export async function readTelemetrySetupForConnector(
  queryable: { query: PoolClient['query'] },
  principalId: string,
): Promise<ConnectorSetupResponse['telemetrySetup'] | undefined> {
  const res = await queryable.query<ConnectorSetupRow>(CONNECTOR_SETUP_QUERY, [principalId]);
  return buildConnectorSetupResponse(principalId, res?.rows?.[0]).telemetrySetup;
}

export class ConnectorClientStateService {
  async upsertClientState(
    principal: { id: string; kind: string },
    rawPayload: unknown,
    auditActor?: AuditActor | null,
  ): Promise<{
    success: true;
    advisory: true;
    schemaVersion: typeof CLIENT_STATE_SCHEMA;
    connectorPrincipalId: string;
    componentCount: number;
    reportedAt: string;
    descriptorSynced?: boolean;
    descriptorUnchanged?: boolean;
    descriptorVersion?: number | null;
  }> {
    if (principal.kind !== 'service') {
      throw new RequestFaultError(403, 'CONNECTOR_PRINCIPAL_REQUIRED', 'Only a connector principal may report client state');
    }
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', 'Client-state payload must be a JSON object');
    }
    const payload = rawPayload as Record<string, unknown>;
    for (const key of Object.keys(payload)) {
      if (!TOP_LEVEL_FIELDS.has(key)) {
        throw new RequestFaultError(400, 'UNKNOWN_FIELD', `Unknown client-state field '${key}'`);
      }
    }
    if (payload.schemaVersion !== CLIENT_STATE_SCHEMA) {
      throw new RequestFaultError(400, 'UNSUPPORTED_CLIENT_STATE_SCHEMA', `schemaVersion must be '${CLIENT_STATE_SCHEMA}'`);
    }

    const harness = optBoundedString(payload.harness, 'harness', 64);
    const boardId = optBoundedString(payload.boardId, 'boardId', 64);
    const trustRootRaw = optBoundedString(payload.trustRoot, 'trustRoot', 32);
    if (trustRootRaw !== null && trustRootRaw !== 'publisher' && trustRootRaw !== 'instance') {
      throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', "trustRoot must be 'publisher' or 'instance'");
    }
    const topInstalledVersion = reqBoundedString(payload.installedVersion, 'installedVersion', 128);
    const topSourceDigest = optSha256(payload.sourceDigest, 'sourceDigest');
    const topRuntimeName = reqBoundedString(payload.runtimeName, 'runtimeName', 64);
    const topRuntimeVersion = optBoundedString(payload.runtimeVersion, 'runtimeVersion', 64);
    const topRuntimeDigest = optSha256(payload.runtimeDigest, 'runtimeDigest');
    const topPlatform = reqBoundedString(payload.platform, 'platform', 64);
    const topArchitecture = reqBoundedString(payload.architecture, 'architecture', 64);
    const discoveredCapabilities = parseDiscoveredCapabilities(payload.discoveredCapabilities);

    if (!payload.components || typeof payload.components !== 'object' || Array.isArray(payload.components)) {
      throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', 'components must be an object');
    }
    const rawComponents = payload.components as Record<string, unknown>;
    const compNames = Object.keys(rawComponents);
    if (compNames.length === 0) {
      throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', 'components must include at least one component');
    }

    interface NormalizedComponentRow {
      component: ClientStateComponent;
      installedVersion: string;
      sourceDigest: string | null;
      runtimeName: string;
      runtimeVersion: string | null;
      runtimeDigest: string | null;
      platform: string;
      architecture: string;
      state: ClientComponentStatus;
      reason: string | null;
      skillVersion: string | null;
      skillDigest: string | null;
    }

    const rows: NormalizedComponentRow[] = [];
    for (const compName of compNames) {
      if (!COMPONENT_SET.has(compName)) {
        throw new RequestFaultError(400, 'UNKNOWN_COMPONENT', `Unknown component '${compName}'`);
      }
      const entry = rawComponents[compName];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', `Component '${compName}' must be an object`);
      }
      const obj = entry as Record<string, unknown>;
      for (const k of Object.keys(obj)) {
        if (!COMPONENT_FIELDS.has(k)) {
          throw new RequestFaultError(400, 'UNKNOWN_FIELD', `Unknown field '${k}' in component '${compName}'`);
        }
      }
      const status = optBoundedString(obj.status, `components.${compName}.status`, 32);
      if (!status || !STATUS_SET.has(status)) {
        throw new RequestFaultError(400, 'INVALID_CLIENT_STATE', `Component '${compName}' has invalid status`);
      }
      rows.push({
        component: compName as ClientStateComponent,
        installedVersion: optBoundedString(obj.installedVersion, `components.${compName}.installedVersion`, 128) ?? topInstalledVersion,
        sourceDigest: obj.sourceDigest !== undefined ? optSha256(obj.sourceDigest, `components.${compName}.sourceDigest`) : topSourceDigest,
        runtimeName: optBoundedString(obj.runtimeName, `components.${compName}.runtimeName`, 64) ?? topRuntimeName,
        runtimeVersion: obj.runtimeVersion !== undefined ? optBoundedString(obj.runtimeVersion, `components.${compName}.runtimeVersion`, 64) : topRuntimeVersion,
        runtimeDigest: obj.runtimeDigest !== undefined ? optSha256(obj.runtimeDigest, `components.${compName}.runtimeDigest`) : topRuntimeDigest,
        platform: optBoundedString(obj.platform, `components.${compName}.platform`, 64) ?? topPlatform,
        architecture: optBoundedString(obj.architecture, `components.${compName}.architecture`, 64) ?? topArchitecture,
        state: status as ClientComponentStatus,
        reason: optBoundedString(obj.reason, `components.${compName}.reason`, 128),
        skillVersion: optBoundedString(obj.version, `components.${compName}.version`, 64),
        skillDigest: optSha256(obj.digest, `components.${compName}.digest`),
      });
    }

    const client = await pool.connect();
    let reportedAtDate = new Date();
    let reportedAt = reportedAtDate.toISOString();
    try {
      await client.query('BEGIN');
      const principalRes = await client.query<{ id: string; kind: string }>(
        `SELECT id, kind FROM principals WHERE id = $1`,
        [principal.id],
      );
      if (principalRes.rowCount === 0 || principalRes.rows[0].kind !== 'service') {
        throw new RequestFaultError(403, 'CONNECTOR_PRINCIPAL_REQUIRED', 'Only a connector principal may report client state');
      }
      const prevRes = await client.query<{ installed_version: string }>(
        `SELECT DISTINCT installed_version FROM connector_client_components WHERE connector_principal_id = $1`,
        [principal.id],
      );
      const prevVersions = new Set((prevRes?.rows ?? []).map((r) => String(r.installed_version)));
      for (const row of rows) {
        const up = await client.query<{ reported_at: Date }>(
          `INSERT INTO connector_client_components (
             connector_principal_id, component, harness, installed_version, source_digest,
             runtime_name, runtime_version, runtime_digest, platform, architecture,
             state, reason, skill_version, skill_digest, trust_root, board_id, reported_at, updated_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NOW(), NOW())
           ON CONFLICT (connector_principal_id, component) DO UPDATE SET
             harness = COALESCE(EXCLUDED.harness, connector_client_components.harness),
             installed_version = EXCLUDED.installed_version,
             source_digest = EXCLUDED.source_digest,
             runtime_name = EXCLUDED.runtime_name,
             runtime_version = EXCLUDED.runtime_version,
             runtime_digest = EXCLUDED.runtime_digest,
             platform = EXCLUDED.platform,
             architecture = EXCLUDED.architecture,
             state = EXCLUDED.state,
             reason = EXCLUDED.reason,
             skill_version = EXCLUDED.skill_version,
             skill_digest = EXCLUDED.skill_digest,
             trust_root = COALESCE(EXCLUDED.trust_root, connector_client_components.trust_root),
             board_id = COALESCE(EXCLUDED.board_id, connector_client_components.board_id),
             reported_at = NOW(),
             updated_at = NOW()
           RETURNING reported_at`,
          [
            principal.id,
            row.component,
            harness,
            row.installedVersion,
            row.sourceDigest,
            row.runtimeName,
            row.runtimeVersion,
            row.runtimeDigest,
            row.platform,
            row.architecture,
            row.state,
            row.reason,
            row.skillVersion,
            row.skillDigest,
            trustRootRaw,
            boardId,
          ],
        );
        if (up.rows[0]?.reported_at) {
          reportedAtDate = new Date(up.rows[0].reported_at);
          reportedAt = reportedAtDate.toISOString();
        }
      }
      if (prevVersions.size > 0 && !prevVersions.has(topInstalledVersion)) {
        const svcRes = await client.query<{
          service_id: string;
          current_descriptor_version: number | null;
          head_published_at: Date | null;
        }>(
          `SELECT s.id::text AS service_id, s.current_descriptor_version, d.created_at AS head_published_at
           FROM services s
           LEFT JOIN service_descriptor_versions d
             ON d.service_id = s.id AND d.version = s.current_descriptor_version
           WHERE s.principal_id = $1 AND s.kind = 'connector'
           ORDER BY s.created_at DESC
           LIMIT 1`,
          [principal.id],
        );
        const svcRow = svcRes?.rows?.[0];
        if (svcRow?.service_id && svcRow.current_descriptor_version !== null && svcRow.head_published_at) {
          const headPublishedDate = new Date(svcRow.head_published_at);
          if (reportedAtDate.getTime() > headPublishedDate.getTime()) {
            const existingNotice = await client.query<{ present: number }>(
              `SELECT 1 AS present
               FROM feed_events
               WHERE object_type = 'service'
                 AND object_id = $1::uuid
                 AND name = $2
                 AND payload->>'installedVersion' = $3
                 AND (payload->>'headDescriptorVersion')::int = $4
               LIMIT 1`,
              [svcRow.service_id, CLIENT_UPDATED_FEED_EVENT, topInstalledVersion, Number(svcRow.current_descriptor_version)],
            );
            if ((existingNotice?.rows?.length ?? 0) === 0) {
              const ownerRootId = await resolveConnectorHumanOwnerRoot(client, svcRow.service_id);
              if (ownerRootId) {
                await feedEventService.emit(client, {
                  name: CLIENT_UPDATED_FEED_EVENT,
                  objectType: 'service',
                  objectId: svcRow.service_id,
                  actorPrincipalId: principal.id,
                  ownerPrincipalId: ownerRootId,
                  payload: {
                    installedVersion: topInstalledVersion,
                    previousVersion: [...prevVersions][0] ?? null,
                    headDescriptorVersion: Number(svcRow.current_descriptor_version),
                    headDescriptorPublishedAt: headPublishedDate.toISOString(),
                    reportedAt,
                  },
                });
              }
            }
          }
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      client.release();
    }

    const syncResult = discoveredCapabilities
      ? await syncConnectorCapabilitiesDescriptor(principal.id, discoveredCapabilities, auditActor)
      : {};

    return {
      success: true,
      advisory: true,
      schemaVersion: CLIENT_STATE_SCHEMA,
      connectorPrincipalId: principal.id,
      componentCount: rows.length,
      reportedAt,
      ...(syncResult.synced ? { descriptorSynced: true, descriptorVersion: syncResult.version ?? null } : {}),
      ...(syncResult.unchanged ? { descriptorUnchanged: true, descriptorVersion: syncResult.version ?? null } : {}),
    };
  }

  async getClientState(
    connectorPrincipalId: string,
    viewer: { id: string; role?: string | null },
  ): Promise<{
    success: true;
    advisory: true;
    connectorPrincipalId: string;
    reportedAt: string | null;
    headDescriptorVersion: number | null;
    headDescriptorPublishedAt: string | null;
    clientUpdatedAfterPublish: boolean;
    components: Record<string, StoredClientComponent>;
  }> {
    if (!UUID_RE.test(connectorPrincipalId)) {
      throw new RequestFaultError(404, 'CONNECTOR_NOT_FOUND', 'Connector not found');
    }
    const targetRes = await pool.query<{ id: string; kind: string; parent_principal_id: string | null }>(
      `SELECT id, kind, parent_principal_id FROM principals WHERE id = $1`,
      [connectorPrincipalId],
    );
    const target = targetRes.rows[0];
    if (!target || target.kind !== 'service') {
      throw new RequestFaultError(404, 'CONNECTOR_NOT_FOUND', 'Connector not found');
    }
    const isAdmin = viewer.role === 'admin';
    const isOwner = target.parent_principal_id === viewer.id;
    const isSelf = target.id === viewer.id;
    if (!isAdmin && !isOwner && !isSelf) {
      // Structural concealment (same pattern as /principals/me/connectors & ConnectorPairingService)
      throw new RequestFaultError(404, 'CONNECTOR_NOT_FOUND', 'Connector not found');
    }

    const res = await pool.query<{
      component: ClientStateComponent;
      harness: string | null;
      installed_version: string;
      source_digest: string | null;
      runtime_name: string;
      runtime_version: string | null;
      runtime_digest: string | null;
      platform: string;
      architecture: string;
      state: ClientComponentStatus;
      reason: string | null;
      skill_version: string | null;
      skill_digest: string | null;
      trust_root: string | null;
      board_id: string | null;
      reported_at: Date;
    }>(
      `SELECT component, harness, installed_version, source_digest, runtime_name, runtime_version,
              runtime_digest, platform, architecture, state, reason, skill_version, skill_digest,
              trust_root, board_id, reported_at
       FROM connector_client_components
       WHERE connector_principal_id = $1
       ORDER BY component ASC`,
      [connectorPrincipalId],
    );

    const components: Record<string, StoredClientComponent> = {};
    let latest: string | null = null;
    for (const row of res.rows) {
      const iso = new Date(row.reported_at).toISOString();
      if (!latest || iso > latest) latest = iso;
      components[row.component] = {
        component: row.component,
        harness: row.harness,
        installedVersion: row.installed_version,
        sourceDigest: row.source_digest,
        runtimeName: row.runtime_name,
        runtimeVersion: row.runtime_version,
        runtimeDigest: row.runtime_digest,
        platform: row.platform,
        architecture: row.architecture,
        status: row.state,
        reason: row.reason,
        skillVersion: row.skill_version,
        skillDigest: row.skill_digest,
        trustRoot: row.trust_root,
        boardId: row.board_id,
        reportedAt: iso,
      };
    }

    let headDescriptorVersion: number | null = null;
    let headDescriptorPublishedAt: string | null = null;
    let clientUpdatedAfterPublish = false;
    const svcMetaRes = await pool.query<{
      current_descriptor_version: number | null;
      head_published_at: Date | null;
      updated_version: string | null;
    }>(
      `SELECT s.current_descriptor_version,
              d.created_at AS head_published_at,
              (
                SELECT fe.payload->>'installedVersion'
                FROM feed_events fe
                WHERE fe.object_type = 'service'
                  AND fe.object_id = s.id
                  AND fe.name = $2
                  AND (d.created_at IS NULL OR fe.occurred_at > d.created_at)
                ORDER BY fe.cursor DESC
                LIMIT 1
              ) AS updated_version
       FROM services s
       LEFT JOIN service_descriptor_versions d
         ON d.service_id = s.id AND d.version = s.current_descriptor_version
       WHERE s.principal_id = $1 AND s.kind = 'connector'
       ORDER BY s.created_at DESC
       LIMIT 1`,
      [connectorPrincipalId, CLIENT_UPDATED_FEED_EVENT],
    );
    const svcMeta = svcMetaRes?.rows?.[0];
    if (svcMeta) {
      headDescriptorVersion = svcMeta.current_descriptor_version !== null && svcMeta.current_descriptor_version !== undefined
        ? Number(svcMeta.current_descriptor_version)
        : null;
      headDescriptorPublishedAt = svcMeta.head_published_at
        ? new Date(svcMeta.head_published_at).toISOString()
        : null;
      const reportedVersions = new Set(Object.values(components).map((c) => c.installedVersion));
      clientUpdatedAfterPublish = Boolean(
        svcMeta.updated_version && reportedVersions.has(String(svcMeta.updated_version)),
      );
    }

    return {
      success: true,
      advisory: true,
      connectorPrincipalId,
      reportedAt: latest,
      headDescriptorVersion,
      headDescriptorPublishedAt,
      clientUpdatedAfterPublish,
      components,
    };
  }

  async getSetupForConnector(principal: { id: string; kind: string }): Promise<ConnectorSetupResponse> {
    if (principal.kind !== 'service') {
      throw new RequestFaultError(403, 'CONNECTOR_PRINCIPAL_REQUIRED', 'Only a connector principal may read its own setup config');
    }
    const res = await pool.query<ConnectorSetupRow>(CONNECTOR_SETUP_QUERY, [principal.id]);
    return buildConnectorSetupResponse(principal.id, res?.rows?.[0]);
  }
}

export const connectorClientStateService = new ConnectorClientStateService();
