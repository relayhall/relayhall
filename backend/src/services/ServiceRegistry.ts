// ServiceRegistry.ts — the Service and Connector registry (RH-P2.1, task a4af8cf2).
//
// A Service is a registered external system; a Connector is a kind of Service
// that pulls and executes work (D-5: one registry, one table). Capability
// descriptors are IMMUTABLE versioned records (strategy §2.1): publishing is
// an append + head bump in one transaction; nothing edits a published
// version; version-level retirement stops new consumers while existing pins
// keep resolving (§4.2), and the execution-profile paths fail closed on
// retired pins (RH-DESIGN.5 R5, wired by RH-P2.2).
//
// Authority split (§2.6.4/§2.9, deliberate): metadata and descriptor
// publishing are agent-plane services:write; retirement/delete are
// services:admin; delivery configuration, visibility tier and runtime mode
// are SUBSCRIPTION-CLASS — writable only through the owner plane (root at
// v1) via the separate owner-plane method, so a prompt-injected connector
// holding services:write structurally cannot repoint its own delivery.
//
// Attribution is server-written (created_by/updated_by principal ids and the
// append-only version record). These events join the board-wide audit log
// when RH-P2.7 builds it; the contract is documented in docs/services.md.
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { lifecyclePolicyService } from './LifecyclePolicyService';
import crypto from 'crypto';
import { OutboundSsrfError, resolveAndValidateOutboundTarget } from '../utils/outboundHttp';
import { principalService } from './PrincipalService';
import { auditService, type AuditActor } from './AuditService';
import {
  computeLifecycleStateDigest,
  evaluateLifecycleWriteGuard,
  lifecycleExporterPinStatus,
} from './KnowledgeLifecycleExporter';
import { StepUpError, stepUpChallengeFor, stepUpService } from './StepUpService';
import { emitDecisionWakeSignal } from '../utils/decisionWakeSignal';
import { DeviceNameError, sanitizeDeviceName } from '../utils/deviceName';
import {
  DescriptorPublishWarning,
  inspectDescriptorWarnings,
  ServiceDescriptor,
  validateDescriptorWithWarnings,
} from '../utils/serviceDescriptor';
import {
  buildOptionHistory,
  diffCounts,
  diffDescriptors,
  type DescriptorDiff,
  type OptionHistory,
} from '../utils/descriptorOptionHistory';
import type { PublishImpact } from './DescriptorPublishImpact';
import type { AuthorizationActor } from './AuthorizationService';
import {
  isKnowledgeCapable,
  isKnowledgeSourceRecord,
  isKnowledgeWriteCapable,
  KnowledgePolicyError,
  RESERVED_SERVICE_SLUGS,
  validateAllowedNetworks,
  validateClaimsMode,
  validateCoreCredentialRef,
  validateKnowledgeEndpoint,
  validateRelevantGroups,
  validateSubjectMode,
  type KnowledgeClaimsMode,
  type KnowledgeSubjectMode,
} from './KnowledgeSourcePolicy';

export const SERVICE_KINDS = ['service', 'connector', 'gateway'] as const;
export type ServiceKind = (typeof SERVICE_KINDS)[number];

export const SERVICE_STATUSES = ['draft', 'published', 'retired'] as const;
export type ServiceStatus = (typeof SERVICE_STATUSES)[number];

export const VISIBILITY_TIERS = ['assigned-only', 'unrestricted'] as const;
export const DELIVERY_MODES = ['webhook', 'poll', 'none'] as const;
export const TELEMETRY_TIERS = ['none', 'presence', 'full'] as const;
export const RUNTIME_MODES = ['direct', 'brokered'] as const;
export const SELECTABILITY_MODES = ['personal', 'on_approval', 'shared'] as const;
export type SelectabilityMode = (typeof SELECTABILITY_MODES)[number];
export const CONNECTOR_CREATION_FLOWS = ['token', 'pairing'] as const;
export type ConnectorCreationFlow = (typeof CONNECTOR_CREATION_FLOWS)[number];

export const SERVICE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MIN_POLL_INTERVAL_SECONDS = 30;
export const DELIVERY_SECRET_ENV_PATTERN = /^[A-Z_][A-Z0-9_]{1,127}$/;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ServiceRecord {
  id: string;
  slug: string;
  name: string;
  description: string;
  kind: ServiceKind;
  runtimeMode: (typeof RUNTIME_MODES)[number];
  status: ServiceStatus;
  visibilityTier: (typeof VISIBILITY_TIERS)[number];
  deliveryMode: (typeof DELIVERY_MODES)[number];
  deliveryEndpoint: string | null;
  deliverySecretEnv: string | null;
  /**
   * Whether a signing secret is configured. The SECRET ITSELF is never
   * returned by any read path — a delivery secret that round-trips through a
   * list response is a secret in every log and cache between here and the
   * caller.
   */
  deliveryHasSecret: boolean;
  deliveryPollIntervalSeconds: number | null;
  telemetryTier: (typeof TELEMETRY_TIERS)[number];
  decisionWakeEnabled: boolean;
  selectability: SelectabilityMode;
  selectabilitySetByPrincipalId: string | null;
  selectabilitySetAt: string | null;
  ownerKind?: string | null;
  isPersonOwned?: boolean;
  automationMarked: boolean;
  automationMarkStored: boolean;
  automationMarkDerived: boolean;
  automationMarkedByPrincipalId: string | null;
  automationMarkedAt: string | null;
  currentDescriptorVersion: number | null;
  /**
   * KNOWLEDGE-DESIGN `94747de9` §4.2 — the owner-plane knowledge
   * configuration. Written ONLY through `updateOwnerPlane` (root sentinel);
   * `services:write` cannot reach any of them, which is the trust surface
   * §4.2 is. `knowledgeCoreCredentialRef` is a reference NAME and never a
   * secret value (§4.2), so unlike `deliverySecret` it reads back.
   */
  knowledgeQueryEndpoint: string | null;
  knowledgeGetEndpoint: string | null;
  /**
   * RB-11 Governor v0 (card `b796067e`, D-8/D-9): the base URL of the
   * source's write surface; core appends the verb. Owner plane only, like
   * every other knowledge field.
   */
  knowledgeWriteEndpoint: string | null;
  knowledgeCoreCredentialRef: string | null;
  knowledgeClaimsMode: KnowledgeClaimsMode;
  knowledgeSubjectMode: KnowledgeSubjectMode;
  knowledgeRelevantGroups: string[];
  knowledgeAllowedNetworks: string[];
  principalId: string | null;
  deviceName?: string | null;
  shareOsHostname?: boolean;
  ownerPrincipalId?: string | null;
  ownerHandle?: string | null;
  ownerDisplayName?: string | null;
  revision: string;
  createdByPrincipalId: string | null;
  updatedByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
  retiredAt: string | null;
}

export interface DescriptorVersionMeta {
  version: number;
  contentHash: string;
  createdByPrincipalId: string | null;
  createdAt: string;
  retiredAt: string | null;
}

export interface DescriptorVersion extends DescriptorVersionMeta {
  descriptor: ServiceDescriptor;
  warnings?: DescriptorPublishWarning[];
}

function parseDeviceFields(deviceRaw: unknown, shareRaw: unknown): {
  hasDeviceName: boolean;
  deviceName: string | null;
  hasShareOsHostname: boolean;
  shareOsHostname: boolean;
} {
  const hasDeviceName = deviceRaw !== undefined;
  let deviceName: string | null = null;
  if (hasDeviceName) {
    try {
      deviceName = sanitizeDeviceName(deviceRaw, 'deviceName');
    } catch (e) {
      const msg = e instanceof DeviceNameError ? e.message : 'Invalid deviceName';
      throw err(422, 'INVALID_SERVICE_VALUE', msg, 'deviceName');
    }
  }
  const hasShareOsHostname = shareRaw !== undefined;
  let shareOsHostname = true;
  if (hasShareOsHostname) {
    if (typeof shareRaw !== 'boolean') {
      throw err(422, 'INVALID_SERVICE_VALUE', 'shareOsHostname must be a boolean', 'shareOsHostname');
    }
    shareOsHostname = shareRaw;
  }
  return { hasDeviceName, deviceName, hasShareOsHostname, shareOsHostname };
}

export class ServiceRegistryError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly field?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ServiceRegistryError';
  }
}

const err = (
  status: number,
  code: string,
  message: string,
  field?: string,
  details?: Record<string, unknown>,
) => new ServiceRegistryError(status, code, message, field, details);

/** Card bc847bd0: service_descriptor_versions.version is a PostgreSQL integer;
 * a Version number past it reached the read and answered 500 (22003). */
function refuseVersionPastInteger(version: number): void {
  if (version > 2147483647) {
    throw err(400, 'INVALID_QUERY_VALUE', 'version must be a positive integer up to 2147483647', 'version');
  }
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/** Stable serialization so content-hash equality means semantic equality. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

const SERVICE_OWNER_SELECT = `
  SELECT s.*,
         hp.id AS owner_principal_id,
         hp.handle AS owner_handle,
         hp.display_name AS owner_display_name,
         hp.kind AS owner_kind,
         sp.kind AS service_principal_kind,
         sp.device_name AS principal_device_name,
         sp.share_os_hostname AS principal_share_os_hostname
    FROM services s
    LEFT JOIN principals sp ON sp.id = s.principal_id
    LEFT JOIN principals hp ON hp.id = CASE
      WHEN sp.parent_principal_id IS NOT NULL THEN sp.parent_principal_id
      WHEN sp.kind = 'human' THEN sp.id
      ELSE NULL
    END`;

function resolveOwnerKind(row: any): string | null {
  if (row.owner_kind) return String(row.owner_kind);
  if (row.service_principal_kind) return String(row.service_principal_kind);
  return null;
}

function mapRow(row: any): ServiceRecord {
  const isConnectorKind = row.kind === 'connector' || row.kind === 'gateway';
  const ownerKind = resolveOwnerKind(row);
  const storedMark = Boolean(row.automation_marked);
  const derivedMark = isConnectorKind && ownerKind !== null && ownerKind !== 'human';
  const automationMarked = isConnectorKind ? (storedMark || derivedMark) : false;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    kind: row.kind,
    runtimeMode: row.runtime_mode,
    status: row.status,
    visibilityTier: row.visibility_tier,
    deliveryMode: row.delivery_mode,
    deliveryEndpoint: row.delivery_endpoint ?? null,
    deliverySecretEnv: row.delivery_secret_env ?? null,
    deliveryHasSecret: Boolean(row.delivery_secret) || Boolean(row.delivery_secret_env),
    deliveryPollIntervalSeconds: row.delivery_poll_interval_seconds ?? null,
    telemetryTier: row.telemetry_tier,
    decisionWakeEnabled: Boolean(row.decision_wake_enabled),
    selectability: (row.selectability as SelectabilityMode) ?? 'personal',
    selectabilitySetByPrincipalId: row.selectability_set_by_principal_id ? String(row.selectability_set_by_principal_id) : null,
    selectabilitySetAt: row.selectability_set_at ? new Date(row.selectability_set_at).toISOString() : null,
    ...(ownerKind !== null ? { ownerKind, isPersonOwned: ownerKind === 'human' } : {}),
    automationMarked,
    automationMarkStored: isConnectorKind ? storedMark : false,
    automationMarkDerived: isConnectorKind ? (!storedMark && derivedMark) : false,
    automationMarkedByPrincipalId: row.automation_marked_by_principal_id ? String(row.automation_marked_by_principal_id) : null,
    automationMarkedAt: row.automation_marked_at ? new Date(row.automation_marked_at).toISOString() : null,
    currentDescriptorVersion: row.current_descriptor_version ?? null,
    knowledgeQueryEndpoint: row.knowledge_query_endpoint ?? null,
    knowledgeGetEndpoint: row.knowledge_get_endpoint ?? null,
    knowledgeWriteEndpoint: row.knowledge_write_endpoint ?? null,
    knowledgeCoreCredentialRef: row.knowledge_core_credential_ref ?? null,
    knowledgeClaimsMode: row.knowledge_claims_mode ?? 'asserted',
    knowledgeSubjectMode: row.knowledge_subject_mode ?? 'pairwise',
    knowledgeRelevantGroups: row.knowledge_relevant_groups ?? [],
    knowledgeAllowedNetworks: row.knowledge_allowed_networks ?? [],
    principalId: row.principal_id ?? null,
    ...(row.owner_principal_id !== undefined ? { ownerPrincipalId: row.owner_principal_id ?? null } : {}),
    ...(row.owner_handle !== undefined ? { ownerHandle: row.owner_handle ?? null } : {}),
    ...(row.owner_display_name !== undefined ? { ownerDisplayName: row.owner_display_name ?? null } : {}),
    revision: row.revision,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    updatedByPrincipalId: row.updated_by_principal_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    retiredAt: row.retired_at ?? null,
  };
}

function mapVersionMeta(row: any): DescriptorVersionMeta {
  return {
    version: row.version,
    contentHash: row.content_hash,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: row.created_at,
    retiredAt: row.retired_at ?? null,
  };
}

function validateName(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 128) {
    throw err(422, 'INVALID_SERVICE_VALUE', 'name must be a non-empty string of at most 128 characters', 'name');
  }
  return value.trim();
}

function validateSlug(value: unknown): string {
  // KNOWLEDGE-DESIGN §9 / census `abc71ffb` F8: `board` is the reserved slug
  // of the in-process pseudo-source, and the knowledge-capability predicate
  // admits it with NO owner-plane endpoint. A write surface that could claim
  // it would let any `services:write` holder become knowledge-capable
  // without the owner-plane act §4.2 exists to be. Reserved rows are written
  // by the migration chain and by nothing else.
  if (typeof value === 'string' && RESERVED_SERVICE_SLUGS.has(value)) {
    throw err(
      422,
      'RESERVED_SERVICE_SLUG',
      `slug '${value}' is reserved for a core-managed source and cannot be registered (design 94747de9 §9)`,
      'slug',
    );
  }
  if (typeof value !== 'string' || !SERVICE_SLUG_PATTERN.test(value)) {
    throw err(
      422,
      'INVALID_SERVICE_VALUE',
      `slug must match ${SERVICE_SLUG_PATTERN} (lowercase letters, digits and '-', max 64 chars)`,
      'slug',
    );
  }
  return value;
}

function validateDescription(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > 4096) {
    throw err(422, 'INVALID_SERVICE_VALUE', 'description must be a string of at most 4096 characters', 'description');
  }
  return value;
}

function validateChoice<T extends readonly string[]>(
  value: unknown,
  choices: T,
  field: string,
): T[number] {
  if (typeof value !== 'string' || !(choices as readonly string[]).includes(value)) {
    throw err(
      422,
      'INVALID_SERVICE_VALUE',
      `${field} must be one of: ${choices.join(', ')}`,
      field,
    );
  }
  return value as T[number];
}

function refuseBrokered(runtimeMode: string): void {
  if (runtimeMode === 'brokered') {
    // C5 v1 cut: the brokered-mode machinery (per-request mint authority)
    // does not ship in v1. The field stays in the contract as the seam;
    // storing 'brokered' before the machinery exists would misdescribe the
    // deployment, so the write surface refuses it explicitly.
    throw err(
      422,
      'BROKERED_MODE_NOT_AVAILABLE',
      "runtime mode 'brokered' is a post-v1 capability (C5 v1 cut): v1 deployments run direct-mode services only",
      'runtimeMode',
    );
  }
}

export interface RegisterServiceInput {
  slug: unknown;
  name: unknown;
  description?: unknown;
  kind?: unknown;
  runtimeMode?: unknown;
  telemetryTier?: unknown;
  /** AZ-S3 (review 87fec3e2 B2): the parentless Account the Connector
   * belongs to. Service Accounts are keyless and cannot authenticate to
   * bootstrap their own first Connector, so a ROOT caller names the owner
   * explicitly; non-root callers may only target themselves (the route
   * enforces that split). Defaults to the acting principal. */
  ownerAccountId?: unknown;
  /** Execution Options v3.8 §2.1: optional initial automation mark choice (`automationMarked`) and wizard path (`creationFlow`: 'token' proposes true, 'pairing' proposes false). */
  automationMarked?: unknown;
  creationFlow?: unknown;
  /**
   * E462 slice S1 (universal harness connector design v1.5, sections 3.1 and
   * 9): the Connector's FIRST capability descriptor, published in the SAME
   * transaction as the registration, after which the service is `published`.
   *
   * Why it rides the registration instead of two follow-up calls: the wake
   * needs exactly one PUBLISHED service for a connector principal and quota and
   * session telemetry need the descriptor's declared tier and product, so a
   * connector that exists without them is silently broken, and the wizard that
   * makes it has no way to repair it. One transaction makes the half-made
   * connector unrepresentable (the reasoning of card 3f145fa3).
   *
   * Connector kind only. The descriptor is validated and published by the
   * ordinary `publishDescriptor` and `update` paths, so nothing here widens
   * what `services:write` could already do through `PUT /services/:id/descriptor`
   * and `PATCH /services/:id`.
   */
  descriptor?: unknown;
  deviceName?: unknown;
  shareOsHostname?: unknown;
}

export interface UpdateServiceInput {
  name?: unknown;
  description?: unknown;
  status?: unknown;
  telemetryTier?: unknown;
  deviceName?: unknown;
  shareOsHostname?: unknown;
}

export interface OwnerPlaneInput {
  runtimeMode?: unknown;
  visibilityTier?: unknown;
  deliveryMode?: unknown;
  deliveryEndpoint?: unknown;
  /** Subscription-class, owner-plane only; write-only (never read back). */
  deliverySecret?: unknown;
  deliverySecretEnv?: unknown;
  deliveryPollIntervalSeconds?: unknown;
  /** E1058/E1085: strictly root login session + single-use step-up, max 1 per Account. */
  decisionWakeEnabled?: unknown;
  /** KNOWLEDGE-DESIGN `94747de9` §4.2 — subscription-class, root only. */
  knowledgeQueryEndpoint?: unknown;
  knowledgeGetEndpoint?: unknown;
  /** RB-11 Governor v0 — the write surface's base URL; root only. */
  knowledgeWriteEndpoint?: unknown;
  knowledgeCoreCredentialRef?: unknown;
  knowledgeClaimsMode?: unknown;
  knowledgeSubjectMode?: unknown;
  knowledgeRelevantGroups?: unknown;
  knowledgeAllowedNetworks?: unknown;
}

/**
 * The seven §4.2 fields plus RB-11 Governor v0's write endpoint, declared
 * ONCE. The owner-plane route's body-key allowlist and the branch below both
 * read this list, so a field cannot be accepted by the route and ignored by
 * the act, or the reverse.
 */
export const KNOWLEDGE_OWNER_PLANE_FIELDS = [
  'knowledgeQueryEndpoint',
  'knowledgeGetEndpoint',
  'knowledgeWriteEndpoint',
  'knowledgeCoreCredentialRef',
  'knowledgeClaimsMode',
  'knowledgeSubjectMode',
  'knowledgeRelevantGroups',
  'knowledgeAllowedNetworks',
] as const;

interface Queryable {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }>;
}

/**
 * E-11: every mutating surface takes a dry-run that validates without
 * writing. Implemented as a real transaction that ROLLBACKs at the commit
 * point, so a dry run exercises exactly the checks a live call would —
 * slug uniqueness, revision binding, descriptor validation — and writes
 * nothing.
 */
export interface MutationOptions {
  dryRun?: boolean;
  auditActor?: AuditActor;
  /**
   * A transaction the CALLER owns (card 3f145fa3).
   *
   * `register` writes a connector-kind registry row and its Connector
   * principal together, which is right as far as it goes — but the FIRST
   * CREDENTIAL is a separate act on `routes/services.ts`, and until this
   * existed the two committed separately. A refused credential therefore left
   * a permanent "no credential" Connector holding the GLOBALLY unique slug
   * (migration 076), with no affordance anywhere in the product to clear it or
   * to issue against it, so even the retry the caller was told to make
   * collided with the wreckage of the attempt before it.
   *
   * When this is supplied the caller owns BEGIN, COMMIT, ROLLBACK and the
   * release; `register` does none of them. `PrincipalService.issueCredential`
   * already takes a caller transaction for exactly this reason (AZ-S4), so the
   * pair can now be one act.
   */
  transaction?: PoolClient;
  /**
   * KA-3 (the E597 amendment, owner ruling E612): a change request's decision
   * applies the owner-plane act as its decider; the decision's ledger (the
   * approval id, the consumed step-up's id and method) rides on the act's own
   * audit row. Never a value.
   */
  auditMetadata?: Record<string, unknown>;
  /**
   * PIN S2 (Option E #3, Q2 A): human deliberate-stop override of
   * `409 LIFECYCLE_STATE_NOT_ACCEPTED`, permitted only from a signed-in
   * dashboard session accompanied by a fresh single-use step-up token.
   */
  allowDeliberateStop?: boolean;
  stepUpConsume?: {
    token: unknown;
    principalId: string;
    action: string;
    targetId: string;
  };
  decisionWakeStepUpConsume?: {
    token: unknown;
    principalId: string;
    action: string;
    targetId: string;
  };
  onLifecyclePreview?: (preview: {
    lifecycleStateDigest: string | null;
    lifecycleStateAccepted: boolean | null;
  }) => void;
  onDescriptorWarnings?: (warnings: DescriptorPublishWarning[]) => void;
  /**
   * Card e8abb985 OL-1 (design §2.4): count the publish's impact over the
   * holders THIS actor may read. Omitted: the answer carries no `impact`.
   */
  impactActor?: AuthorizationActor;
}

const finish = (client: Queryable, dryRun: boolean | undefined) =>
  client.query(dryRun ? 'ROLLBACK' : 'COMMIT');

/**
 * The transaction a mutation runs in (card 08792425, two-way registration of a
 * knowledge source): the CALLER's, when `MutationOptions.transaction` is given,
 * or one this module opens and owns. The registration act creates a Service,
 * publishes its descriptor, publishes the Service and sets its knowledge
 * fields as ONE act, so a refusal at any step leaves nothing behind, exactly
 * as `register` and the first credential commit together (card 3f145fa3).
 * A caller transaction and a dry run are mutually exclusive, as in `register`.
 */
async function openMutation(options: MutationOptions): Promise<{ client: PoolClient; owns: boolean }> {
  if (options.transaction && options.dryRun) {
    throw err(500, 'DRY_RUN_IN_CALLER_TRANSACTION',
      "A dry run cannot run inside a caller-owned transaction: the rollback that makes it dry is the caller's to issue");
  }
  if (options.transaction) return { client: options.transaction, owns: false };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
  } catch (e) {
    client.release();
    throw e;
  }
  return { client, owns: true };
}

async function lockService(executor: Queryable, id: string): Promise<any> {
  const result = await executor.query('SELECT * FROM services WHERE id = $1 FOR UPDATE', [id]);
  if (result.rows.length === 0) {
    throw err(404, 'SERVICE_NOT_FOUND', 'Service not found');
  }
  return result.rows[0];
}

function requireRevision(revision: string | undefined, head: any): void {
  if (typeof revision !== 'string' || revision.length === 0) {
    throw err(400, 'REVISION_REQUIRED', 'The last observed revision is required (If-Match)');
  }
  if (revision !== head.revision) {
    throw err(412, 'REVISION_MISMATCH', 'The service changed since it was last read; reload and retry');
  }
}

function refuseRetired(head: any): void {
  if (head.status === 'retired') {
    throw err(409, 'SERVICE_RETIRED', 'This service is retired; retirement is not reversible (§4.4)');
  }
}

async function isGuardedKnowledgeSourceRow(
  client: Queryable,
  id: string,
  head: any,
  extraEndpoint: string | null = null,
): Promise<boolean> {
  if (isKnowledgeSourceRecord(head) || Boolean(extraEndpoint)) return true;
  const exporter = lifecycleExporterPinStatus();
  if (!exporter.configured) return false;
  if (exporter.lastValidatedSourceId === String(id).toLowerCase()) return true;
  if (exporter.configValid && exporter.lastValidatedSourceId) return false;
  const reg = await client.query(
    'SELECT 1 FROM knowledge_source_registrations WHERE service_id = $1 LIMIT 1',
    [id],
  );
  return reg.rows.length > 0;
}

async function consumeOwnerPlaneStepUp(
  client: Queryable,
  spec: NonNullable<MutationOptions['stepUpConsume']>,
  missingMessage: string,
): Promise<{ tokenId: string; method: string }> {
  if (typeof spec.token !== 'string' || spec.token.length === 0) {
    const challenge = await stepUpChallengeFor(spec.principalId, spec.action, spec.targetId, client);
    throw new StepUpError(403, 'STEP_UP_REQUIRED', missingMessage, challenge);
  }
  return stepUpService.consume(client, {
    token: spec.token,
    principalId: spec.principalId,
    action: spec.action,
    targetId: spec.targetId,
  });
}

async function consumeDeliberateStopStepUp(
  client: Queryable,
  spec: NonNullable<MutationOptions['stepUpConsume']>,
): Promise<{ tokenId: string; method: string }> {
  return consumeOwnerPlaneStepUp(
    client,
    spec,
    'Overriding the lifecycle state pin requires a single-use step-up token bound to (knowledge.source.lifecycle_deliberate_stop, the service id)',
  );
}

export class ServiceRegistry {
  async list(filters: {
    kind?: string;
    status?: string;
    includeRetired?: boolean;
  } = {}): Promise<ServiceRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters.kind !== undefined) {
      clauses.push(`s.kind = $${params.length + 1}`);
      params.push(validateChoice(filters.kind, SERVICE_KINDS, 'kind'));
    }
    if (filters.status !== undefined) {
      clauses.push(`s.status = $${params.length + 1}`);
      params.push(validateChoice(filters.status, SERVICE_STATUSES, 'status'));
    } else if (!filters.includeRetired) {
      clauses.push(`s.status <> 'retired'`);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    const result = await pool.query(
      `${SERVICE_OWNER_SELECT}${where}
        ORDER BY s.name ASC`,
      params,
    );
    return result.rows.map(mapRow);
  }

  async isKnowledgeSource(
    serviceOrId: string | ServiceRecord,
    queryable: Queryable = pool,
  ): Promise<boolean> {
    const record = typeof serviceOrId === 'string'
      ? await this.getByIdOrSlug(serviceOrId)
      : serviceOrId;
    if (isKnowledgeSourceRecord(record)) return true;
    const reg = await queryable.query(
      'SELECT 1 FROM knowledge_source_registrations WHERE service_id = $1 LIMIT 1',
      [record.id],
    );
    return isKnowledgeSourceRecord({
      slug: record.slug,
      knowledgeQueryEndpoint: record.knowledgeQueryEndpoint,
      hasKnowledgeRegistration: reg.rows.length > 0,
    });
  }

  /** Resolve by UUID or slug (the personalities-registry precedent). */
  async getByIdOrSlug(idOrSlug: string, queryable: Queryable = pool): Promise<ServiceRecord> {
    const bySlug = !UUID_PATTERN.test(idOrSlug);
    const result = await queryable.query(
      `SELECT * FROM services WHERE ${bySlug ? 'slug' : 'id'} = $1`,
      [idOrSlug],
    );
    if (result.rows.length === 0) {
      throw err(404, 'SERVICE_NOT_FOUND', 'Service not found');
    }
    return mapRow(result.rows[0]);
  }

  /** Resolve by UUID or slug hydrated with owner principal metadata (kind, handle, automation mark derivation). */
  async getWithOwnerByIdOrSlug(idOrSlug: string, queryable: Queryable = pool): Promise<ServiceRecord> {
    const bySlug = !UUID_PATTERN.test(idOrSlug);
    const result = await queryable.query(
      `${SERVICE_OWNER_SELECT} WHERE s.${bySlug ? 'slug' : 'id'} = $1`,
      [idOrSlug],
    );
    if (result.rows.length === 0) {
      throw err(404, 'SERVICE_NOT_FOUND', 'Service not found');
    }
    return mapRow(result.rows[0]);
  }

  async register(
    input: RegisterServiceInput,
    actorPrincipalId: string | null,
    options: MutationOptions = {},
  ): Promise<ServiceRecord> {
    const slug = validateSlug(input.slug);
    const name = validateName(input.name);
    const description = validateDescription(input.description);
    const kind = input.kind === undefined ? 'service' : validateChoice(input.kind, SERVICE_KINDS, 'kind');
    const runtimeMode =
      input.runtimeMode === undefined
        ? 'direct'
        : validateChoice(input.runtimeMode, RUNTIME_MODES, 'runtimeMode');
    refuseBrokered(runtimeMode);
    // The first descriptor is validated BEFORE anything is written, so a
    // malformed one is a named refusal that never opened a transaction, and its
    // declared tier can seed the registry column (an explicit `telemetryTier`
    // on the registration still wins).
    let firstDescriptor: ServiceDescriptor | null = null;
    if (input.descriptor !== undefined) {
      if (kind !== 'connector' && kind !== 'gateway') {
        throw err(422, 'INVALID_SERVICE_VALUE',
          'A first descriptor at registration applies only to connector-kind registrations', 'descriptor');
      }
      firstDescriptor = validateDescriptorWithWarnings(input.descriptor).descriptor;
    }
    const telemetryTier =
      input.telemetryTier === undefined
        ? (firstDescriptor?.telemetry?.tier ?? 'none')
        : validateChoice(input.telemetryTier, TELEMETRY_TIERS, 'telemetryTier');
    let creationFlow: ConnectorCreationFlow | undefined;
    if (input.creationFlow !== undefined) {
      creationFlow = validateChoice(input.creationFlow, CONNECTOR_CREATION_FLOWS, 'creationFlow');
    }
    if (input.automationMarked !== undefined && typeof input.automationMarked !== 'boolean') {
      throw err(422, 'INVALID_SERVICE_VALUE', 'automationMarked must be a boolean', 'automationMarked');
    }
    if ((input.automationMarked !== undefined || creationFlow !== undefined) && kind !== 'connector' && kind !== 'gateway') {
      throw err(422, 'INVALID_SERVICE_VALUE', 'automationMarked is only configurable for Connector or Gateway services', 'automationMarked');
    }
    const parsedDevice = parseDeviceFields(input.deviceName, input.shareOsHostname);
    if ((parsedDevice.hasDeviceName || parsedDevice.hasShareOsHostname) && kind !== 'connector' && kind !== 'gateway') {
      throw err(422, 'INVALID_SERVICE_VALUE', 'deviceName and shareOsHostname apply only to Connector or Gateway services', parsedDevice.hasDeviceName ? 'deviceName' : 'shareOsHostname');
    }

    // A caller transaction and a dry run are mutually exclusive by
    // construction: a dry run's whole mechanism is rolling back at the commit
    // point, and the commit point belongs to the caller here. Refused loudly
    // rather than silently choosing one of the two meanings.
    if (options.transaction && options.dryRun) {
      throw err(500, 'DRY_RUN_IN_CALLER_TRANSACTION',
        'A dry run cannot run inside a caller-owned transaction: the rollback that makes it dry is the caller\'s to issue');
    }
    const client = options.transaction ?? await pool.connect();
    const ownsTransaction = options.transaction === undefined;
    try {
      if (ownsTransaction) await client.query('BEGIN');
      // AZ-S3 (A17.2, 097): a connector-kind registry row and its Connector
      // principal are created together in ONE transaction. The Connector is
      // a delegated identity: its parent is the ACTING parentless Account,
      // its own() expression is the explicit wide default (recorded here
      // and on the audit trail; AZ-S5 refines the creation surface with
      // narrowing input), and its purpose names the registry row.
      let connectorPrincipalId: string | null = null;
      let connectorOwnerAccountId: string | null = null;
      let connectorOwnerKind: string | null = null;
      let storedAutomationMark = false;
      if (kind === 'connector' || kind === 'gateway') {
        const ownerAccountId = typeof input.ownerAccountId === 'string' && input.ownerAccountId
          ? input.ownerAccountId
          : actorPrincipalId;
        if (!ownerAccountId) {
          throw err(422, 'CONNECTOR_NEEDS_ACCOUNT', 'Connector registration requires an owning Account principal (A17.2)');
        }
        const actorRow = await client.query(
          'SELECT id, kind, status, parent_principal_id, legacy_identity FROM principals WHERE id = $1',
          [ownerAccountId]);
        const owner = actorRow.rows[0];
        if (!owner || owner.parent_principal_id || owner.kind === 'agent' || owner.status !== 'active' || owner.legacy_identity) {
          throw err(422, 'CONNECTOR_NEEDS_ACCOUNT', 'A Connector parent must be an active, non-legacy, parentless Account (design 4d961e37 §3)');
        }
        // AZ-A12 clause 3(b): a Group principal is parentless but never a
        // parent: no Connector is minted under a Group.
        if (owner.kind === 'group') {
          throw err(422, 'CONNECTOR_NEEDS_ACCOUNT', 'A Connector parent must be an Account; a Group principal is never a parent (AZ-A12 clause 3b)');
        }
        // The principals.handle column is VARCHAR(64) (062) while slugs run
        // to 64 chars (review 2fcd548c B4): the derivation keeps the plain
        // 'connector-<slug>' form whenever it fits and otherwise truncates
        // with an md5 suffix — deterministic, collision-safe, and shared
        // verbatim with the 097 backfill.
        const connectorHandle = kind === 'gateway' ? gatewayHandleFor(slug) : connectorHandleFor(slug);
        const principalInsert = await client.query(
          `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression, device_name, share_os_hostname)
           VALUES ('service', $1, $2, 'active', $3, $4, $5::jsonb, $6, $7)
           RETURNING id`,
          [connectorHandle, name, owner.id,
           (kind === 'gateway' ? 'Gateway for service ' : 'Connector for service ') + slug,
           JSON.stringify({ scopes: 'parent', objects: 'parent' }),
           parsedDevice.hasDeviceName ? parsedDevice.deviceName : null,
           parsedDevice.hasShareOsHostname ? parsedDevice.shareOsHostname : true],
        );
        connectorPrincipalId = String(principalInsert.rows[0].id);
        connectorOwnerKind = owner.kind ? String(owner.kind) : null;
        connectorOwnerAccountId = owner.kind === 'human' ? String(owner.id) : null;
        if (owner.kind !== 'human') {
          if (input.automationMarked === false) {
            throw err(
              422,
              'AUTOMATION_MARK_NON_PERSON_IMMUTABLE',
              'A Connector whose owner is not a person is always treated as an Automation Connector; its automation mark cannot be removed',
              'automationMarked',
            );
          }
          // §10 row 24: non-person-owned Connectors are treated as marked without storing the mark.
          storedAutomationMark = false;
        } else if (typeof input.automationMarked === 'boolean') {
          storedAutomationMark = input.automationMarked;
        } else if (creationFlow === 'token') {
          storedAutomationMark = true;
        }
      }
      const result = await client.query(
        `INSERT INTO services (slug, name, description, kind, runtime_mode, telemetry_tier,
                               principal_id, created_by_principal_id, updated_by_principal_id,
                               automation_marked, automation_marked_by_principal_id, automation_marked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10, $11)
         RETURNING *`,
        [
          slug, name, description, kind, runtimeMode, telemetryTier, connectorPrincipalId,
          actorPrincipalId,
          storedAutomationMark,
          storedAutomationMark ? actorPrincipalId : null,
          storedAutomationMark ? new Date().toISOString() : null,
        ],
      );
      let record = mapRow(result.rows[0]);
      if (kind === 'connector' || kind === 'gateway') {
        record = {
          ...record,
          deviceName: parsedDevice.hasDeviceName ? parsedDevice.deviceName : null,
          shareOsHostname: parsedDevice.hasShareOsHostname ? parsedDevice.shareOsHostname : true,
        };
      }
      if (kind === 'connector') {
        await client.query(
          `INSERT INTO connector_tool_settings (service_id, is_enabled, owner_principal_id, updated_by_principal_id)
           VALUES ($1, FALSE, $2, $3)
           ON CONFLICT (service_id) DO NOTHING`,
          [record.id, connectorOwnerAccountId, actorPrincipalId],
        );
      }
      if (firstDescriptor) {
        // Publish version 1 and move to `published` on THIS client, through the
        // same two methods `PUT /descriptor` and `PATCH /services/:id` use, so
        // validation, the lifecycle-policy check and the revision discipline
        // are the ones that already exist. `publishDescriptor` re-validates the
        // raw input, which is idempotent.
        const publication = await this.publishDescriptor(
          record.id,
          input.descriptor,
          record.revision,
          actorPrincipalId,
          { transaction: client, onDescriptorWarnings: options.onDescriptorWarnings },
        );
        record = await this.update(
          record.id, { status: 'published' }, publication.service.revision, actorPrincipalId,
          { transaction: client });
      }
      if (storedAutomationMark && !options.dryRun) {
        await auditService.record(
          {
            action: 'service.automation_mark.set',
            actor: options.auditActor ?? {
              principalId: actorPrincipalId,
              handle: actorPrincipalId ?? 'system',
              authMethod: actorPrincipalId ? 'session' : 'system',
            },
            resourceType: 'service',
            resourceId: record.id,
            metadata: {
              previous: false,
              next: true,
              ...(creationFlow ? { creationFlow } : {}),
            },
          },
          client,
        );
      }
      const baseHydrated = record;
      const hydrated: ServiceRecord = (kind === 'connector' || kind === 'gateway') && connectorOwnerKind !== null
        ? {
            ...baseHydrated,
            ownerKind: connectorOwnerKind,
            isPersonOwned: connectorOwnerKind === 'human',
            automationMarked: baseHydrated.automationMarkStored || connectorOwnerKind !== 'human',
            automationMarkDerived: !baseHydrated.automationMarkStored && connectorOwnerKind !== 'human',
          }
        : baseHydrated;
      if (ownsTransaction) await finish(client, options.dryRun);
      return hydrated;
    } catch (e) {
      // The caller's transaction is the caller's to unwind: rolling it back
      // here would silently discard writes it made BEFORE calling us, and the
      // route that owns it rolls back on this same throw.
      if (ownsTransaction) await client.query('ROLLBACK');
      if (e instanceof Error && e.message.includes('duplicate key')) {
        throw err(409, 'SERVICE_SLUG_TAKEN', `A service with slug '${slug}' already exists`, 'slug');
      }
      throw e;
    } finally {
      if (ownsTransaction) client.release();
    }
  }

  async update(
    id: string,
    input: UpdateServiceInput,
    revision: string | undefined,
    actorPrincipalId: string | null,
    options: MutationOptions = {},
  ): Promise<ServiceRecord> {
    const { client, owns } = await openMutation(options);
    try {
      const head = await lockService(client, id);
      requireRevision(revision, head);
      refuseRetired(head);

      const parsedDevice = parseDeviceFields(input.deviceName, input.shareOsHostname);
      if ((parsedDevice.hasDeviceName || parsedDevice.hasShareOsHostname) && !head.principal_id) {
        throw err(
          422,
          'INVALID_SERVICE_VALUE',
          'deviceName and shareOsHostname apply only to Connector or Gateway services',
          parsedDevice.hasDeviceName ? 'deviceName' : 'shareOsHostname',
        );
      }

      const sets: string[] = [];
      const params: unknown[] = [id];
      const push = (column: string, value: unknown) => {
        params.push(value);
        sets.push(`${column} = $${params.length}`);
      };

      if (input.name !== undefined) push('name', validateName(input.name));
      if (input.description !== undefined) push('description', validateDescription(input.description));
      if (input.telemetryTier !== undefined) {
        push('telemetry_tier', validateChoice(input.telemetryTier, TELEMETRY_TIERS, 'telemetryTier'));
      }
      if (input.status !== undefined) {
        const status = validateChoice(input.status, SERVICE_STATUSES, 'status');
        if (status === 'retired') {
          // Retirement is the admin verb and has its own surface (§4.4, R5).
          throw err(
            422,
            'INVALID_SERVICE_VALUE',
            "status 'retired' is set through the retire surface (services:admin), not a metadata update",
            'status',
          );
        }
        if (status === 'published' && head.current_descriptor_version === null) {
          throw err(
            409,
            'SERVICE_HAS_NO_DESCRIPTOR',
            'A service cannot be published before its first capability-descriptor version',
            'status',
          );
        }
        push('status', status);
      }

      const hasDeviceChange = parsedDevice.hasDeviceName || parsedDevice.hasShareOsHostname;
      if (sets.length === 0 && !hasDeviceChange) {
        throw err(400, 'NO_FIELDS_TO_UPDATE', 'No updatable field was supplied');
      }
      if (hasDeviceChange && head.principal_id) {
        const pSets: string[] = [];
        const pParams: unknown[] = [head.principal_id];
        if (parsedDevice.hasDeviceName) {
          pParams.push(parsedDevice.deviceName);
          pSets.push(`device_name = $${pParams.length}`);
        }
        if (parsedDevice.hasShareOsHostname) {
          pParams.push(parsedDevice.shareOsHostname);
          pSets.push(`share_os_hostname = $${pParams.length}`);
        }
        await client.query(`UPDATE principals SET ${pSets.join(', ')} WHERE id = $1`, pParams);
      }
      push('updated_by_principal_id', actorPrincipalId);

      const result = await client.query(
        `UPDATE services SET ${sets.join(', ')}, revision = gen_random_uuid(), updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        params,
      );
      // Leftover L1 of the lifecycle pin race design: the route passes an
      // audit actor when the Service is a knowledge source, and the act then
      // leaves an audit row in the same transaction. Field names only.
      if (!options.dryRun && options.auditActor) {
        await auditService.record({
          action: 'service.update',
          actor: options.auditActor,
          resourceType: 'service',
          resourceId: id,
          metadata: {
            slug: head.slug,
            changedFields: Object.keys(input).filter((field) => (input as Record<string, unknown>)[field] !== undefined),
            ...(options.auditMetadata ?? {}),
          },
        }, client);
      }
      if (owns) await finish(client, options.dryRun);
      if (owns && !options.dryRun && head.decision_wake_enabled) {
        emitDecisionWakeSignal();
      }
      const updated = mapRow(result.rows[0]);
      if (head.principal_id && (input.deviceName !== undefined || input.shareOsHostname !== undefined)) {
        const pRow = await client.query('SELECT device_name, share_os_hostname FROM principals WHERE id = $1', [head.principal_id]);
        if (pRow.rows[0]) {
          updated.deviceName = pRow.rows[0].device_name ? String(pRow.rows[0].device_name) : null;
          updated.shareOsHostname = Boolean(pRow.rows[0].share_os_hostname);
        }
      }
      return updated;
    } catch (e) {
      // The caller's transaction is the caller's to unwind (see register).
      if (owns) await client.query('ROLLBACK');
      throw e;
    } finally {
      if (owns) client.release();
    }
  }

  /**
   * Owner-plane fields (subscription-class, §2.6.4): delivery configuration,
   * visibility tier and runtime mode. The route for this method sits behind
   * the root sentinel; it deliberately shares no surface with update().
   */
  async updateOwnerPlane(
    id: string,
    input: OwnerPlaneInput,
    revision: string | undefined,
    actorPrincipalId: string | null,
    options: MutationOptions = {},
  ): Promise<ServiceRecord> {
    const { client, owns } = await openMutation(options);
    try {
      // Lock the parent Account row BEFORE locking any `services` row when
      // toggling decisionWakeEnabled so concurrent toggles on sibling Connectors
      // under the same Account serialize cleanly without deadlocking on `services`.
      if (input.decisionWakeEnabled !== undefined) {
        const pre = await client.query(
          `SELECT p.parent_principal_id::text AS account_id
             FROM services s
             JOIN principals p ON p.id = s.principal_id
            WHERE s.id = $1`,
          [id],
        );
        if (pre.rows[0]?.account_id) {
          await client.query('SELECT id FROM principals WHERE id = $1 FOR UPDATE', [pre.rows[0].account_id]);
        }
      }
      const head = await lockService(client, id);
      requireRevision(revision, head);
      refuseRetired(head);

      const sets: string[] = [];
      const params: unknown[] = [id];
      const push = (column: string, value: unknown) => {
        params.push(value);
        sets.push(`${column} = $${params.length}`);
      };

      if (input.runtimeMode !== undefined) {
        const mode = validateChoice(input.runtimeMode, RUNTIME_MODES, 'runtimeMode');
        refuseBrokered(mode);
        push('runtime_mode', mode);
      }
      if (input.visibilityTier !== undefined) {
        push('visibility_tier', validateChoice(input.visibilityTier, VISIBILITY_TIERS, 'visibilityTier'));
      }

      if (input.decisionWakeEnabled !== undefined) {
        if (typeof input.decisionWakeEnabled !== 'boolean') {
          throw err(422, 'INVALID_SERVICE_VALUE', 'decisionWakeEnabled must be a boolean', 'decisionWakeEnabled');
        }
        if (head.kind !== 'connector') {
          throw err(422, 'INVALID_SERVICE_VALUE', 'decisionWakeEnabled is only supported for Connector services', 'decisionWakeEnabled');
        }
        if (input.decisionWakeEnabled === false) {
          // E1112: unflagging must ALWAYS succeed on a non-retired Connector, even if its
          // principal is missing/disabled or its parent Account is inactive or legacy.
          if (head.principal_id) {
            const principalRow = (await client.query(
              `SELECT p.parent_principal_id::text AS account_id
                 FROM principals p
                WHERE p.id = $1
                FOR UPDATE OF p`,
              [head.principal_id],
            )).rows[0];
            if (principalRow?.account_id) {
              await client.query('SELECT id FROM principals WHERE id = $1 FOR UPDATE', [principalRow.account_id]);
            }
          }
          push('decision_wake_enabled', false);
          push('decision_wake_account_principal_id', null);
        } else {
          if (!head.principal_id) {
            throw err(422, 'INVALID_SERVICE_VALUE', 'decisionWakeEnabled is only supported for Connector services', 'decisionWakeEnabled');
          }
          const principalRow = (await client.query(
            `SELECT p.id::text AS id, p.parent_principal_id::text AS parent_principal_id,
                    acc.id::text AS account_id, acc.kind AS account_kind, acc.status AS account_status,
                    acc.parent_principal_id AS account_parent, acc.legacy_identity AS account_legacy
               FROM principals p
               LEFT JOIN principals acc ON acc.id = p.parent_principal_id
              WHERE p.id = $1
              FOR UPDATE OF p`,
            [head.principal_id],
          )).rows[0];
          if (
            !principalRow
            || !principalRow.account_id
            || principalRow.account_kind !== 'human'
            || principalRow.account_status !== 'active'
            || principalRow.account_parent !== null
            || principalRow.account_legacy === true
          ) {
            throw err(
              422,
              'INVALID_SERVICE_VALUE',
              'decisionWakeEnabled requires a Connector parented to an active rootless human Account',
              'decisionWakeEnabled',
            );
          }
          // Serialize concurrent toggles per parent Account and check sibling Connectors under lock.
          await client.query('SELECT id FROM principals WHERE id = $1 FOR UPDATE', [principalRow.account_id]);
          const siblings = await client.query(
            `SELECT s.id::text AS id, s.decision_wake_enabled
               FROM services s
               JOIN principals p ON p.id = s.principal_id
              WHERE p.parent_principal_id = $1
                AND s.kind = 'connector'
              ORDER BY s.id
              FOR UPDATE OF s`,
            [principalRow.account_id],
          );
          const conflicting = siblings.rows.find((row: any) => String(row.id) !== id && row.decision_wake_enabled === true);
          if (conflicting) {
            throw err(
              409,
              'DECISION_WAKE_CONNECTOR_ALREADY_FLAGGED',
              'Another Connector under this Account already has decision wake enabled',
              'decisionWakeEnabled',
            );
          }
          push('decision_wake_enabled', true);
        }
      }

      const deliveryTouched =
        input.deliveryMode !== undefined ||
        input.deliveryEndpoint !== undefined ||
        input.deliverySecret !== undefined ||
        input.deliverySecretEnv !== undefined ||
        input.deliveryPollIntervalSeconds !== undefined;
      if (deliveryTouched) {
        if (input.deliverySecret !== undefined && input.deliverySecret !== null) {
          throw err(
            422,
            'INVALID_SERVICE_VALUE',
            'Inline deliverySecret is forbidden; configure deliverySecretEnv instead',
            'deliverySecret',
          );
        }
        const mode =
          input.deliveryMode !== undefined
            ? validateChoice(input.deliveryMode, DELIVERY_MODES, 'deliveryMode')
            : head.delivery_mode;
        let endpoint =
          input.deliveryEndpoint !== undefined ? input.deliveryEndpoint : head.delivery_endpoint;
        let pollInterval =
          input.deliveryPollIntervalSeconds !== undefined
            ? input.deliveryPollIntervalSeconds
            : head.delivery_poll_interval_seconds;
        let secret = head.delivery_secret;
        let secretEnv =
          input.deliverySecretEnv !== undefined
            ? (input.deliverySecretEnv === null ? null : String(input.deliverySecretEnv).trim())
            : (head.delivery_secret_env ?? null);

        if (input.deliverySecretEnv !== undefined && input.deliverySecretEnv !== null) {
          if (typeof input.deliverySecretEnv !== 'string' || !DELIVERY_SECRET_ENV_PATTERN.test(secretEnv ?? '')) {
            throw err(
              422,
              'INVALID_SERVICE_VALUE',
              'deliverySecretEnv must be an environment variable name matching ^[A-Z_][A-Z0-9_]{1,127}$',
              'deliverySecretEnv',
            );
          }
          secret = null;
        }

        if (mode === 'webhook') {
          if (typeof endpoint !== 'string' || endpoint.length === 0) {
            throw err(422, 'INVALID_SERVICE_VALUE', "delivery mode 'webhook' requires deliveryEndpoint", 'deliveryEndpoint');
          }
          const hasSecretEnv = typeof secretEnv === 'string' && DELIVERY_SECRET_ENV_PATTERN.test(secretEnv);
          const hasLegacySecret = typeof secret === 'string' && secret.length > 0;
          if (!hasSecretEnv && !hasLegacySecret) {
            throw err(
              422,
              'INVALID_SERVICE_VALUE',
              "delivery mode 'webhook' requires deliverySecretEnv — every delivery is HMAC-signed",
              'deliverySecretEnv',
            );
          }
          try {
            await resolveAndValidateOutboundTarget(endpoint, {
              allowHttpInNonProd: true,
              requireResolvableDns: process.env.NODE_ENV === 'production',
            });
          } catch (e) {
            if (e instanceof OutboundSsrfError) {
              throw err(422, 'INVALID_SERVICE_VALUE', e.message, 'deliveryEndpoint');
            }
            throw err(422, 'INVALID_SERVICE_VALUE', 'deliveryEndpoint must be a valid absolute http(s) URL', 'deliveryEndpoint');
          }
          pollInterval = null;
        } else if (mode === 'poll') {
          if (
            typeof pollInterval !== 'number' ||
            !Number.isInteger(pollInterval) ||
            pollInterval < MIN_POLL_INTERVAL_SECONDS
          ) {
            throw err(
              422,
              'INVALID_SERVICE_VALUE',
              `delivery mode 'poll' requires an integer deliveryPollIntervalSeconds >= ${MIN_POLL_INTERVAL_SECONDS}`,
              'deliveryPollIntervalSeconds',
            );
          }
          endpoint = null;
          secret = null;
          secretEnv = null;
        } else {
          endpoint = null;
          secret = null;
          secretEnv = null;
          pollInterval = null;
        }
        push('delivery_mode', mode);
        push('delivery_endpoint', endpoint);
        push('delivery_secret', secret);
        push('delivery_secret_env', secretEnv);
        push('delivery_poll_interval_seconds', pollInterval);
      }

      // ── KNOWLEDGE-DESIGN `94747de9` §4.2, the knowledge source plane ──
      //
      // Evaluated as ONE act over the EFFECTIVE row (the supplied value,
      // else the stored one) rather than field by field, because every rule
      // §4.2 states is a rule about a COMBINATION: an endpoint needs a
      // credential reference, a get endpoint needs a query endpoint, and an
      // endpoint needs a descriptor block with a non-empty compartment list.
      // Validating each field alone would admit a PATCH that clears the
      // credential reference and leaves the endpoint standing — precisely
      // the half-configured state §4.2 says cannot exist.
      let effectiveAllowedNetworks = (head.knowledge_allowed_networks ?? []) as string[];
      let effectiveQueryEndpoint = (head.knowledge_query_endpoint ?? null) as string | null;
      let effectiveGetEndpoint = (head.knowledge_get_endpoint ?? null) as string | null;
      let effectiveWriteEndpoint = (head.knowledge_write_endpoint ?? null) as string | null;
      let effectiveCredentialRef = (head.knowledge_core_credential_ref ?? null) as string | null;
      let effectiveClaimsMode = (head.knowledge_claims_mode ?? 'asserted') as KnowledgeClaimsMode;
      let effectiveSubjectMode = (head.knowledge_subject_mode ?? 'pairwise') as KnowledgeSubjectMode;
      let effectiveRelevantGroups = (head.knowledge_relevant_groups ?? []) as string[];

      const knowledgeTouched = KNOWLEDGE_OWNER_PLANE_FIELDS.some(
        (field) => (input as Record<string, unknown>)[field] !== undefined,
      );
      if (knowledgeTouched) {
        try {
          const allowedNetworks = input.knowledgeAllowedNetworks !== undefined
            ? validateAllowedNetworks(input.knowledgeAllowedNetworks, 'knowledgeAllowedNetworks')
            : ((head.knowledge_allowed_networks ?? []) as string[]);

          const queryEndpoint = input.knowledgeQueryEndpoint === undefined
            ? ((head.knowledge_query_endpoint ?? null) as string | null)
            : input.knowledgeQueryEndpoint === null
              ? null
              : validateKnowledgeEndpoint(input.knowledgeQueryEndpoint, 'knowledgeQueryEndpoint', allowedNetworks);
          const getEndpoint = input.knowledgeGetEndpoint === undefined
            ? ((head.knowledge_get_endpoint ?? null) as string | null)
            : input.knowledgeGetEndpoint === null
              ? null
              : validateKnowledgeEndpoint(input.knowledgeGetEndpoint, 'knowledgeGetEndpoint', allowedNetworks);
          // RB-11 Governor v0: the write surface rides the SAME outbound
          // policy as the read endpoints — https only, no credentials or
          // fragment, a literal host classified under the same allowed
          // networks — because core dials it the same way.
          const writeEndpoint = input.knowledgeWriteEndpoint === undefined
            ? ((head.knowledge_write_endpoint ?? null) as string | null)
            : input.knowledgeWriteEndpoint === null
              ? null
              : validateKnowledgeEndpoint(input.knowledgeWriteEndpoint, 'knowledgeWriteEndpoint', allowedNetworks);
          const credentialRef = input.knowledgeCoreCredentialRef === undefined
            ? ((head.knowledge_core_credential_ref ?? null) as string | null)
            : input.knowledgeCoreCredentialRef === null
              ? null
              : validateCoreCredentialRef(input.knowledgeCoreCredentialRef, 'knowledgeCoreCredentialRef');
          const claimsMode = input.knowledgeClaimsMode === undefined
            ? ((head.knowledge_claims_mode ?? 'asserted') as KnowledgeClaimsMode)
            : validateClaimsMode(input.knowledgeClaimsMode, 'knowledgeClaimsMode');
          const subjectMode = input.knowledgeSubjectMode === undefined
            ? ((head.knowledge_subject_mode ?? 'pairwise') as KnowledgeSubjectMode)
            : validateSubjectMode(input.knowledgeSubjectMode, 'knowledgeSubjectMode');
          const relevantGroups = input.knowledgeRelevantGroups !== undefined
            ? validateRelevantGroups(input.knowledgeRelevantGroups, 'knowledgeRelevantGroups')
            : ((head.knowledge_relevant_groups ?? []) as string[]);

          // §4.2, review R1-2: "REQUIRED for every external source in BOTH
          // claims modes ... a source with no core-credential arrangement
          // cannot be registered at all". The claims mode is deliberately
          // NOT consulted: what `claims_mode='none'` omits is the
          // ASSERTION, never the channel authentication this reference is.
          if (queryEndpoint !== null && credentialRef === null) {
            throw err(
              422,
              'KNOWLEDGE_CREDENTIAL_REQUIRED',
              'a knowledge source requires knowledgeCoreCredentialRef in BOTH claims modes — every dial authenticates core to the source before anything is read (design 94747de9 §4.2)',
              'knowledgeCoreCredentialRef',
            );
          }
          if (getEndpoint !== null && queryEndpoint === null) {
            throw err(
              422,
              'KNOWLEDGE_ENDPOINT_INCOMPLETE',
              'knowledgeGetEndpoint requires knowledgeQueryEndpoint — the get endpoint defaults to the query endpoint (design 94747de9 §4.2)',
              'knowledgeGetEndpoint',
            );
          }
          // RB-11 Governor v0: a write surface is a write surface OF a
          // knowledge source — the committed note is read back through the
          // same source — so it needs the query endpoint (and therefore,
          // through the rule above, the channel credential).
          if (writeEndpoint !== null && queryEndpoint === null) {
            throw err(
              422,
              'KNOWLEDGE_ENDPOINT_INCOMPLETE',
              'knowledgeWriteEndpoint requires knowledgeQueryEndpoint — a write surface belongs to a knowledge source that can be read back (RB-11 Governor v0, D-8)',
              'knowledgeWriteEndpoint',
            );
          }
          if (writeEndpoint !== null && claimsMode !== 'asserted') {
            throw err(
              422,
              'KNOWLEDGE_WRITE_REQUIRES_ASSERTED',
              "knowledgeWriteEndpoint requires knowledgeClaimsMode 'asserted' — a write is attributed to the RelayHall Account the assertion attests (RB-11 Governor v0, C.4)",
              'knowledgeWriteEndpoint',
            );
          }

          // §4.2, review R1-1/R1-3: the owner-plane act REFUSES an endpoint set
          // against a descriptor with no block or an empty compartment list.
          // Read inside THIS transaction, under the row lock taken above, so
          // a concurrent descriptor publish cannot slip between check and
          // write.
          if (queryEndpoint !== null) {
            const descriptorRows = head.current_descriptor_version === null
              ? { rows: [] as Array<{ descriptor: ServiceDescriptor }> }
              : await client.query(
                'SELECT descriptor FROM service_descriptor_versions WHERE service_id = $1 AND version = $2',
                [id, head.current_descriptor_version],
              );
            const block = descriptorRows.rows[0]?.descriptor?.knowledgeSource ?? null;
            // RB-11 Governor v0: the WRITE half, asked of the ONE write
            // predicate. Checked first so an endpoint against a block with no
            // `write` declaration is refused by its own name.
            if (writeEndpoint !== null && isKnowledgeCapable({ slug: head.slug, knowledgeQueryEndpoint: queryEndpoint }, block)
              && !isKnowledgeWriteCapable({
                slug: head.slug, knowledgeQueryEndpoint: queryEndpoint,
                knowledgeWriteEndpoint: writeEndpoint, knowledgeClaimsMode: claimsMode,
              }, block)) {
              throw err(
                422,
                'KNOWLEDGE_WRITE_BLOCK_REQUIRED',
                "setting knowledgeWriteEndpoint requires the current descriptor to be a protocol_version 2 dynamic-opaque knowledgeSource block carrying write {protocol_version: 1, kinds: ['note']} — publish that descriptor version first (RB-11 Governor v0, D-9)",
                'knowledgeWriteEndpoint',
              );
            }
            // The ONE capability predicate (KnowledgeSourcePolicy). The act
            // refuses exactly the states the predicate would refuse, so the
            // row can never hold a configuration the reader will not honour.
            if (!isKnowledgeCapable({ slug: head.slug, knowledgeQueryEndpoint: queryEndpoint }, block)) {
              throw err(
                422,
                'KNOWLEDGE_DESCRIPTOR_BLOCK_REQUIRED',
                'setting a knowledge endpoint requires the current descriptor to carry a knowledgeSource block with a NON-EMPTY compartment list (design 94747de9 §4.2; sol R1-1/R1-3)',
                'knowledgeQueryEndpoint',
              );
            }
          }

          effectiveAllowedNetworks = allowedNetworks;
          effectiveQueryEndpoint = queryEndpoint;
          effectiveGetEndpoint = getEndpoint;
          effectiveWriteEndpoint = writeEndpoint;
          effectiveCredentialRef = credentialRef;
          effectiveClaimsMode = claimsMode;
          effectiveSubjectMode = subjectMode;
          effectiveRelevantGroups = relevantGroups;

          push('knowledge_query_endpoint', queryEndpoint);
          push('knowledge_get_endpoint', getEndpoint);
          push('knowledge_write_endpoint', writeEndpoint);
          push('knowledge_core_credential_ref', credentialRef);
          push('knowledge_claims_mode', claimsMode);
          push('knowledge_subject_mode', subjectMode);
          push('knowledge_relevant_groups', relevantGroups);
          push('knowledge_allowed_networks', allowedNetworks);
        } catch (policyError) {
          // The policy module is deliberately free of registry imports (it
          // is shared with the dial client), so its refusals arrive as
          // KnowledgePolicyError and are re-raised in the registry's own
          // error class — otherwise a NAMED 422 would reach the caller as
          // an opaque 500 and the operator would learn nothing.
          if (policyError instanceof KnowledgePolicyError) {
            throw err(422, policyError.code, policyError.message, policyError.field);
          }
          throw policyError;
        }
      }

      if (sets.length === 0) {
        throw err(400, 'NO_FIELDS_TO_UPDATE', 'No owner-plane field was supplied');
      }

      const needsOwnerPlaneDigest =
        Boolean(options.dryRun) ||
        lifecycleExporterPinStatus().configured ||
        Boolean(options.allowDeliberateStop) ||
        Boolean(options.onLifecyclePreview);

      let resultingStateDigest: string | null = null;
      if (needsOwnerPlaneDigest && head.current_descriptor_version !== null) {
        const currentHashRows = await client.query(
          'SELECT content_hash FROM service_descriptor_versions WHERE service_id = $1 AND version = $2',
          [id, head.current_descriptor_version],
        );
        const currentContentHash = currentHashRows.rows[0]?.content_hash;
        if (typeof currentContentHash === 'string' && currentContentHash.length > 0) {
          resultingStateDigest = computeLifecycleStateDigest({
            serviceId: id,
            descriptorContentHash: currentContentHash,
            ownerPlane: {
              knowledgeQueryEndpoint: effectiveQueryEndpoint,
              knowledgeGetEndpoint: effectiveGetEndpoint,
              knowledgeWriteEndpoint: effectiveWriteEndpoint,
              knowledgeCoreCredentialRef: effectiveCredentialRef,
              knowledgeClaimsMode: effectiveClaimsMode,
              knowledgeSubjectMode: effectiveSubjectMode,
              knowledgeRelevantGroups: effectiveRelevantGroups,
              knowledgeAllowedNetworks: effectiveAllowedNetworks,
            },
          });
        }
      }

      const isOnlyDecisionWakeUnflag =
        input.decisionWakeEnabled === false
        && Object.entries(input).every(([k, v]) => v === undefined || k === 'decisionWakeEnabled');
      const isKnowledgeSource = isOnlyDecisionWakeUnflag
        ? false
        : await isGuardedKnowledgeSourceRow(client, id, head, effectiveQueryEndpoint);
      const guardDecision = evaluateLifecycleWriteGuard({
        serviceId: id,
        isKnowledgeSource,
        resultingStateDigest,
        dryRun: Boolean(options.dryRun),
        allowDeliberateStop: Boolean(options.allowDeliberateStop),
      });
      if (!guardDecision.ok) {
        throw err(
          guardDecision.status,
          guardDecision.code,
          guardDecision.message,
          undefined,
          guardDecision.lifecycleStateDigest
            ? { lifecycleStateDigest: guardDecision.lifecycleStateDigest }
            : undefined,
        );
      }
      options.onLifecyclePreview?.({
        lifecycleStateDigest: guardDecision.lifecycleStateDigest,
        lifecycleStateAccepted: guardDecision.lifecycleStateAccepted,
      });

      const consumedStepUp = options.stepUpConsume && !options.dryRun
        ? await consumeDeliberateStopStepUp(client, options.stepUpConsume)
        : null;
      const consumedDecisionWakeStepUp = options.decisionWakeStepUpConsume && !options.dryRun
        ? await consumeOwnerPlaneStepUp(
            client,
            options.decisionWakeStepUpConsume,
            'Setting decisionWakeEnabled requires a single-use step-up token bound to (service.decision_wake.set, the service id)',
          )
        : null;

      push('updated_by_principal_id', actorPrincipalId);

      let result;
      try {
        result = await client.query(
          `UPDATE services SET ${sets.join(', ')}, revision = gen_random_uuid(), updated_at = NOW()
           WHERE id = $1 RETURNING *`,
          params,
        );
      } catch (dbErr: any) {
        if (dbErr?.code === '23505' && String(dbErr?.constraint ?? '').includes('uq_services_decision_wake_account')) {
          throw err(
            409,
            'DECISION_WAKE_CONNECTOR_ALREADY_FLAGGED',
            'Another Connector under this Account already has decision wake enabled',
            'decisionWakeEnabled',
          );
        }
        throw dbErr;
      }
      if (!options.dryRun) {
        await auditService.record({
          action: 'subscription.configuration.update',
          actor: options.auditActor ?? {
            principalId: actorPrincipalId,
            handle: actorPrincipalId ?? 'system',
            authMethod: actorPrincipalId ? 'unknown' : 'system',
          },
          resourceType: 'service',
          resourceId: id,
          metadata: {
            changedFields: Object.keys(input),
            deliveryEndpointChanged: input.deliveryEndpoint !== undefined,
            // The VALUE never enters the audit record — only the fact of a
            // change, exactly as the subscription plane audits secrets.
            deliverySecretChanged: input.deliverySecret !== undefined || input.deliverySecretEnv !== undefined,
            ...(consumedStepUp
              ? {
                  allowUnacceptedLifecycleState: true,
                  deliberateLifecycleStop: guardDecision.deliberateStopUsed,
                  resultingLifecycleState: guardDecision.lifecycleStateDigest,
                  stepUpTokenId: consumedStepUp.tokenId,
                  stepUpMethod: consumedStepUp.method,
                }
              : {}),
            ...(consumedDecisionWakeStepUp
              ? {
                  decisionWakeEnabled: input.decisionWakeEnabled,
                  stepUpTokenId: consumedDecisionWakeStepUp.tokenId,
                  stepUpMethod: consumedDecisionWakeStepUp.method,
                }
              : {}),
            ...(options.auditMetadata ?? {}),
          },
        }, client);
      }
      if (owns) await finish(client, options.dryRun);
      if (owns && !options.dryRun && input.decisionWakeEnabled !== undefined) {
        emitDecisionWakeSignal();
      }
      return mapRow(result.rows[0]);
    } catch (e) {
      // The caller's transaction is the caller's to unwind (see register).
      if (owns) await client.query('ROLLBACK');
      throw e;
    } finally {
      if (owns) client.release();
    }
  }

  /**
   * Publish a new immutable descriptor version: validate, append, bump the
   * head pointer — one transaction. Identical content (canonical-JSON hash)
   * is refused explicitly rather than silently bumping a version.
   */
  async setSelectability(
    id: string,
    mode: SelectabilityMode,
    revision: string | undefined,
    actorPrincipalId: string | null,
    options: MutationOptions & {
      stepUpEvidence?: { tokenId: string; method: string };
      selectabilityStepUpConsume?: NonNullable<MutationOptions['stepUpConsume']>;
    } = {},
  ): Promise<ServiceRecord> {
    const validMode = validateChoice(mode, SELECTABILITY_MODES, 'selectability');
    const { client, owns } = await openMutation(options);
    try {
      const head = await lockService(client, id);
      if (revision !== undefined) requireRevision(revision, head);
      refuseRetired(head);
      if (head.kind !== 'connector' && head.kind !== 'gateway') {
        throw err(422, 'INVALID_SERVICE_VALUE', 'selectability is only configurable for Connector or Gateway services', 'selectability');
      }
      const consumedStepUp = options.selectabilityStepUpConsume && !options.dryRun
        ? await consumeOwnerPlaneStepUp(
            client,
            options.selectabilityStepUpConsume,
            'Changing Connector selectability requires a single-use step-up token bound to (service.selectability.set, the service id)',
          )
        : options.stepUpEvidence ?? null;
      await client.query(
        `UPDATE services
            SET selectability = $2,
                selectability_set_by_principal_id = $3::uuid,
                selectability_set_at = NOW(),
                updated_by_principal_id = $3::uuid,
                revision = gen_random_uuid(),
                updated_at = NOW()
          WHERE id = $1::uuid
          RETURNING *`,
        [id, validMode, actorPrincipalId],
      );
      if (!options.dryRun) {
        await auditService.record(
          {
            action: 'service.selectability.set',
            actor: options.auditActor ?? {
              principalId: actorPrincipalId,
              handle: actorPrincipalId ?? 'system',
              authMethod: actorPrincipalId ? 'session' : 'system',
            },
            resourceType: 'service',
            resourceId: id,
            metadata: {
              previous: head.selectability ?? 'personal',
              next: validMode,
              ...(consumedStepUp ? { stepUpTokenId: consumedStepUp.tokenId, stepUpMethod: consumedStepUp.method } : {}),
              ...(options.auditMetadata ?? {}),
            },
          },
          client,
        );
      }
      const hydrated = await this.getWithOwnerByIdOrSlug(id, client);
      if (owns) await finish(client, options.dryRun);
      return hydrated;
    } catch (e) {
      if (owns) await client.query('ROLLBACK');
      throw e;
    } finally {
      if (owns) client.release();
    }
  }

  /**
   * Set or remove a Connector's automation mark (§2.1, §10 row 24, E1398).
   * Non-person-owned Connectors are always treated as marked without storing
   * `automation_marked = TRUE` and refuse removal.
   */
  async setAutomationMark(
    id: string,
    automationMarked: boolean,
    revision: string | undefined,
    actorPrincipalId: string | null,
    options: MutationOptions & {
      stepUpEvidence?: { tokenId: string; method: string };
      automationMarkStepUpConsume?: NonNullable<MutationOptions['stepUpConsume']>;
    } = {},
  ): Promise<ServiceRecord> {
    if (typeof automationMarked !== 'boolean') {
      throw err(422, 'INVALID_SERVICE_VALUE', 'automationMarked must be a boolean', 'automationMarked');
    }
    const { client, owns } = await openMutation(options);
    try {
      const head = await lockService(client, id);
      if (revision !== undefined) requireRevision(revision, head);
      refuseRetired(head);
      if (head.kind !== 'connector' && head.kind !== 'gateway') {
        throw err(422, 'INVALID_SERVICE_VALUE', 'automationMarked is only configurable for Connector or Gateway services', 'automationMarked');
      }
      const hydratedBefore = await this.getWithOwnerByIdOrSlug(id, client);
      if (!hydratedBefore.isPersonOwned) {
        if (!automationMarked) {
          throw err(
            422,
            'AUTOMATION_MARK_NON_PERSON_IMMUTABLE',
            'A Connector whose owner is not a person is always treated as an Automation Connector; its automation mark cannot be removed',
            'automationMarked',
          );
        }
        // Already derived-marked without a stored flag (§10 row 24).
        if (owns) await finish(client, options.dryRun);
        return hydratedBefore;
      }

      const consumedStepUp = !automationMarked && options.automationMarkStepUpConsume && !options.dryRun
        ? await consumeOwnerPlaneStepUp(
            client,
            options.automationMarkStepUpConsume,
            'Removing an Automation Connector mark requires a single-use step-up confirmation bound to (service.automation_mark.remove, the service id)',
          )
        : options.stepUpEvidence ?? null;

      await client.query(
        `UPDATE services
            SET automation_marked = $2,
                automation_marked_by_principal_id = $3::uuid,
                automation_marked_at = NOW(),
                updated_by_principal_id = $3::uuid,
                revision = gen_random_uuid(),
                updated_at = NOW()
          WHERE id = $1::uuid`,
        [id, automationMarked, actorPrincipalId],
      );

      if (!options.dryRun) {
        await auditService.record(
          {
            action: automationMarked ? 'service.automation_mark.set' : 'service.automation_mark.remove',
            actor: options.auditActor ?? {
              principalId: actorPrincipalId,
              handle: actorPrincipalId ?? 'system',
              authMethod: actorPrincipalId ? 'session' : 'system',
            },
            resourceType: 'service',
            resourceId: id,
            metadata: {
              previous: Boolean(head.automation_marked),
              next: automationMarked,
              ...(consumedStepUp ? { stepUpTokenId: consumedStepUp.tokenId, stepUpMethod: consumedStepUp.method } : {}),
              ...(options.auditMetadata ?? {}),
            },
          },
          client,
        );
      }
      const hydrated = await this.getByIdOrSlug(id, client);
      if (owns) await finish(client, options.dryRun);
      return hydrated;
    } catch (e) {
      if (owns) await client.query('ROLLBACK');
      throw e;
    } finally {
      if (owns) client.release();
    }
  }

  /**
   * Live per-request check (§2 & §2.1): TRUE when `principalId` is a Connector
   * marked as an automation Connector (stored on person-owned, or derived on
   * any non-person-owned service principal). Always FALSE for `human` and `agent`
   * principals (already-minted Agents stay unchanged).
   */
  async isPrincipalAutomationMarked(principalId: string | null | undefined, queryable: Queryable = pool): Promise<boolean> {
    if (!principalId || !UUID_PATTERN.test(principalId)) return false;
    const res = await queryable.query(
      `SELECT sp.kind AS principal_kind,
              sp.legacy_identity,
              s.kind AS service_kind,
              s.automation_marked,
              COALESCE(hp.kind, sp.kind) AS owner_kind
         FROM principals sp
         LEFT JOIN principals hp ON hp.id = sp.parent_principal_id
         LEFT JOIN services s ON s.principal_id = sp.id AND s.kind IN ('connector', 'gateway')
        WHERE sp.id = $1::uuid
        LIMIT 1`,
      [principalId],
    );
    const row = res.rows[0];
    if (!row || row.legacy_identity === true) return false;
    if (String(row.principal_kind ?? '') !== 'service') return false;
    if (String(row.owner_kind ?? '') !== 'human') return true;
    return Boolean(row.automation_marked);
  }

  async publishDescriptor(
    id: string,
    rawDescriptor: unknown,
    revision: string | undefined,
    actorPrincipalId: string | null,
    options: MutationOptions = {},
  ): Promise<{
    service: ServiceRecord;
    descriptorVersion: DescriptorVersion;
    warnings?: DescriptorPublishWarning[];
    lifecycleStateDigest?: string | null;
    lifecycleStateAccepted?: boolean | null;
    previousVersion: number | null;
    diff: DescriptorDiff;
    impact?: PublishImpact;
  }> {
    const { client, owns } = await openMutation(options);
    try {
      const head = await lockService(client, id);
      requireRevision(revision, head);
      refuseRetired(head);

      const { descriptor, warnings } = validateDescriptorWithWarnings(rawDescriptor);
      if (warnings.length > 0) options.onDescriptorWarnings?.(warnings);

      // §4.2's "no half-configured state can exist", the OTHER direction.
      // The owner-plane act refuses an endpoint without a block; without
      // this, an agent-plane `services:write` publish could DROP the block
      // from under a configured endpoint and reach the same forbidden state
      // from the other side. §4.3 binds the block to routing only — "never
      // where anything is sent" — and this is what makes that true: a
      // descriptor publish cannot silently decommission a configured source,
      // it can only narrow or widen which queries route to it.
      if (head.knowledge_query_endpoint && !isKnowledgeCapable(
        { slug: head.slug, knowledgeQueryEndpoint: head.knowledge_query_endpoint },
        descriptor.knowledgeSource ?? null,
      )) {
        throw err(
          422,
          'KNOWLEDGE_DESCRIPTOR_BLOCK_REQUIRED',
          'this Service has a knowledge endpoint configured on the owner plane, so its descriptor must keep a knowledgeSource block with a NON-EMPTY compartment list — clear the endpoint on the owner plane first (design 94747de9 §4.2)',
          'descriptor.knowledgeSource',
        );
      }
      // RB-11 Governor v0, the same rule for the WRITE half: a publish may
      // not drop the `write` block from under a configured write endpoint.
      if (head.knowledge_write_endpoint && !isKnowledgeWriteCapable(
        {
          slug: head.slug,
          knowledgeQueryEndpoint: head.knowledge_query_endpoint,
          knowledgeWriteEndpoint: head.knowledge_write_endpoint,
          knowledgeClaimsMode: head.knowledge_claims_mode ?? 'asserted',
        },
        descriptor.knowledgeSource ?? null,
      )) {
        throw err(
          422,
          'KNOWLEDGE_WRITE_BLOCK_REQUIRED',
          'this Service has a knowledge write endpoint configured on the owner plane, so its descriptor must keep the knowledgeSource write block — clear knowledgeWriteEndpoint on the owner plane first (RB-11 Governor v0, D-9)',
          'descriptor.knowledgeSource.write',
        );
      }

      const hash = sha256Hex(canonicalJson(descriptor));

      let previousDescriptor: ServiceDescriptor | null = null;
      if (head.current_descriptor_version !== null) {
        const current = await client.query(
          'SELECT content_hash, descriptor FROM service_descriptor_versions WHERE service_id = $1 AND version = $2',
          [id, head.current_descriptor_version],
        );
        previousDescriptor = (current.rows[0]?.descriptor as ServiceDescriptor | undefined) ?? null;
        if (current.rows.length > 0 && current.rows[0].content_hash === hash) {
          throw err(
            409,
            'DESCRIPTOR_UNCHANGED',
            'This descriptor is byte-identical to the current version; publishing it would bump the version without changing the contract',
          );
        }
      }

      const nextResult = await client.query(
        'SELECT COALESCE(MAX(version), 0) + 1 AS next FROM service_descriptor_versions WHERE service_id = $1',
        [id],
      );
      const nextVersion = Number(nextResult.rows[0].next);

      await lifecyclePolicyService.evaluate(client, {
        action: 'service-descriptor.publish',
        subject: { kind: 'service-descriptor', id: `${id}:${nextVersion}`, revision: head.revision },
        current: { serviceId: id, version: head.current_descriptor_version },
        proposed: { serviceId: id, version: nextVersion },
      });

      const resultingStateDigest = computeLifecycleStateDigest({
        serviceId: id,
        descriptorContentHash: hash,
        ownerPlane: {
          knowledgeQueryEndpoint: (head.knowledge_query_endpoint ?? null) as string | null,
          knowledgeGetEndpoint: (head.knowledge_get_endpoint ?? null) as string | null,
          knowledgeWriteEndpoint: (head.knowledge_write_endpoint ?? null) as string | null,
          knowledgeCoreCredentialRef: (head.knowledge_core_credential_ref ?? null) as string | null,
          knowledgeClaimsMode: (head.knowledge_claims_mode ?? 'asserted') as KnowledgeClaimsMode,
          knowledgeSubjectMode: (head.knowledge_subject_mode ?? 'pairwise') as KnowledgeSubjectMode,
          knowledgeRelevantGroups: (head.knowledge_relevant_groups ?? []) as string[],
          knowledgeAllowedNetworks: (head.knowledge_allowed_networks ?? []) as string[],
        },
      });
      const isKnowledgeSource =
        Boolean(descriptor.knowledgeSource) ||
        (await isGuardedKnowledgeSourceRow(client, id, head, null));
      const guardDecision = evaluateLifecycleWriteGuard({
        serviceId: id,
        isKnowledgeSource,
        resultingStateDigest,
        dryRun: Boolean(options.dryRun),
        allowDeliberateStop: Boolean(options.allowDeliberateStop),
      });
      if (!guardDecision.ok) {
        throw err(
          guardDecision.status,
          guardDecision.code,
          guardDecision.message,
          undefined,
          guardDecision.lifecycleStateDigest
            ? { lifecycleStateDigest: guardDecision.lifecycleStateDigest }
            : undefined,
        );
      }
      options.onLifecyclePreview?.({
        lifecycleStateDigest: guardDecision.lifecycleStateDigest,
        lifecycleStateAccepted: guardDecision.lifecycleStateAccepted,
      });

      const consumedStepUp = options.stepUpConsume && !options.dryRun
        ? await consumeDeliberateStopStepUp(client, options.stepUpConsume)
        : null;

      const inserted = await client.query(
        `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash, created_by_principal_id)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [id, nextVersion, JSON.stringify(descriptor), hash, actorPrincipalId],
      );
      const updated = await client.query(
        `UPDATE services
         SET current_descriptor_version = $2, revision = gen_random_uuid(),
             updated_by_principal_id = $3, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [id, nextVersion, actorPrincipalId],
      );
      // Card e8abb985 slice OL-1 (design §2.2, §2.4): what this version added,
      // withdrew and changed against the previous head, and — when the caller
      // names whose read authority to count under — how many holders it puts
      // into a blocking class. Inside this transaction, so a dry run measures
      // exactly what would be published.
      const diff = diffDescriptors(previousDescriptor, descriptor);
      // Loaded on use: the impact count reads the authorization repository,
      // which this registry must not import at module load (cycle hazard).
      const impact = options.impactActor
        ? await (await import('./DescriptorPublishImpact')).computePublishImpact(client, {
            service: { id, slug: String(head.slug) },
            previousVersion: head.current_descriptor_version ?? null,
            previous: previousDescriptor,
            next: descriptor,
            diff,
            actor: options.impactActor,
          })
        : undefined;
      // Leftover L1: a knowledge source's descriptor publish leaves an audit
      // row (the route passes the actor for a knowledge source, or when
      // deliberate-stop override step-up was consumed). OL-1 (design §1.1,
      // §2.4): every CONNECTOR descriptor publish leaves one too, with the
      // diff counts (counts only: no value leaves the version row, C3).
      const isConnector = String(head.kind ?? '') === 'connector';
      if (!options.dryRun && (options.auditActor || consumedStepUp || isConnector)) {
        await auditService.record({
          action: 'service.descriptor_publish',
          actor: options.auditActor ?? {
            principalId: actorPrincipalId,
            handle: actorPrincipalId ?? 'system',
            authMethod: actorPrincipalId ? 'session' : 'system',
          },
          resourceType: 'service',
          resourceId: id,
          metadata: {
            slug: head.slug,
            previousVersion: head.current_descriptor_version ?? null,
            version: nextVersion,
            contentHash: hash,
            diff: diffCounts(diff),
            ...(consumedStepUp
              ? {
                  allowUnacceptedLifecycleState: true,
                  deliberateLifecycleStop: guardDecision.deliberateStopUsed,
                  resultingLifecycleState: guardDecision.lifecycleStateDigest,
                  stepUpTokenId: consumedStepUp.tokenId,
                  stepUpMethod: consumedStepUp.method,
                }
              : {}),
            ...(options.auditMetadata ?? {}),
          },
        }, client);
      }
      if (owns) await finish(client, options.dryRun);
      if (!options.dryRun) this.optionHistoryCache.delete(id);
      const row = inserted.rows[0];
      return {
        service: mapRow(updated.rows[0]),
        descriptorVersion: {
          ...mapVersionMeta(row),
          descriptor,
          ...(warnings.length > 0 ? { warnings } : {}),
        },
        ...(warnings.length > 0 ? { warnings } : {}),
        previousVersion: head.current_descriptor_version ?? null,
        diff,
        ...(impact ? { impact } : {}),
        ...(options.dryRun
          ? {
              lifecycleStateDigest: guardDecision.lifecycleStateDigest,
              lifecycleStateAccepted: guardDecision.lifecycleStateAccepted,
            }
          : {}),
      };
    } catch (e) {
      // The caller's transaction is the caller's to unwind (see register).
      if (owns) await client.query('ROLLBACK');
      throw e;
    } finally {
      if (owns) client.release();
    }
  }

  /** The current descriptor (head pointer), if any. */
  async getCurrentDescriptor(id: string): Promise<DescriptorVersion> {
    const service = await this.getByIdOrSlug(id);
    if (service.currentDescriptorVersion === null) {
      throw err(404, 'DESCRIPTOR_NOT_FOUND', 'This service has no capability descriptor yet');
    }
    return this.getDescriptorVersion(service.id, service.currentDescriptorVersion);
  }

  async listDescriptorVersions(id: string): Promise<DescriptorVersionMeta[]> {
    const service = await this.getByIdOrSlug(id);
    const result = await pool.query(
      `SELECT version, content_hash, created_by_principal_id, created_at, retired_at
       FROM service_descriptor_versions
       WHERE service_id = $1
       ORDER BY version DESC`,
      [service.id],
    );
    return result.rows.map(mapVersionMeta);
  }

  async getDescriptorVersion(id: string, version: number): Promise<DescriptorVersion> {
    if (!Number.isInteger(version) || version < 1) {
      throw err(400, 'INVALID_QUERY_VALUE', 'version must be a positive integer', 'version');
    }
    refuseVersionPastInteger(version);
    const service = await this.getByIdOrSlug(id);
    const result = await pool.query(
      `SELECT version, descriptor, content_hash, created_by_principal_id, created_at, retired_at
       FROM service_descriptor_versions
       WHERE service_id = $1 AND version = $2`,
      [service.id, version],
    );
    if (result.rows.length === 0) {
      throw err(404, 'DESCRIPTOR_VERSION_NOT_FOUND', 'No such descriptor version');
    }
    const row = result.rows[0];
    const warnings = inspectDescriptorWarnings(row.descriptor);
    return {
      ...mapVersionMeta(row),
      descriptor: row.descriptor,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  /**
   * Card e8abb985 OL-1 (design §2.1): process cache of the option history,
   * keyed by the inputs that can change it (head version, version count,
   * newest version retirement). A publish or version retirement in this
   * process drops the entry; elsewhere the key mismatch does. Immutable
   * version bodies are cached forever by (service, version).
   */
  private readonly optionHistoryCache = new Map<string, { key: string; history: OptionHistory }>();
  private readonly descriptorBodyCache = new Map<string, ServiceDescriptor>();
  private static readonly OPTION_CACHE_LIMIT = 512;

  private rememberBody(serviceId: string, version: number, descriptor: ServiceDescriptor): void {
    const key = `${serviceId}:${version}`;
    if (this.descriptorBodyCache.has(key)) return;
    if (this.descriptorBodyCache.size >= ServiceRegistry.OPTION_CACHE_LIMIT) {
      const oldest = this.descriptorBodyCache.keys().next().value;
      if (oldest !== undefined) this.descriptorBodyCache.delete(oldest);
    }
    this.descriptorBodyCache.set(key, descriptor);
  }

  /** Every stored version of one Service, oldest first, with bodies (served from the body cache). */
  private async loadVersionsWithBodies(serviceId: string): Promise<Array<{
    version: number; contentHash: string; createdByPrincipalId: string | null;
    createdAt: string; retiredAt: string | null; descriptor: ServiceDescriptor;
  }>> {
    const meta = await pool.query(
      `SELECT version, content_hash, created_by_principal_id, created_at, retired_at
         FROM service_descriptor_versions
        WHERE service_id = $1
        ORDER BY version ASC`,
      [serviceId],
    );
    const missing = meta.rows
      .map((r) => Number(r.version))
      .filter((v) => !this.descriptorBodyCache.has(`${serviceId}:${v}`));
    if (missing.length > 0) {
      const bodies = await pool.query(
        `SELECT version, descriptor FROM service_descriptor_versions
          WHERE service_id = $1 AND version = ANY($2::int[])`,
        [serviceId, missing],
      );
      for (const b of bodies.rows) this.rememberBody(serviceId, Number(b.version), b.descriptor as ServiceDescriptor);
    }
    const out = [];
    for (const r of meta.rows) {
      const version = Number(r.version);
      let descriptor = this.descriptorBodyCache.get(`${serviceId}:${version}`);
      if (!descriptor) {
        // Evicted between the two reads (a very large registry): read it directly.
        const one = await pool.query(
          'SELECT descriptor FROM service_descriptor_versions WHERE service_id = $1 AND version = $2',
          [serviceId, version],
        );
        descriptor = one.rows[0]?.descriptor as ServiceDescriptor;
      }
      out.push({
        version,
        contentHash: String(r.content_hash),
        createdByPrincipalId: r.created_by_principal_id ?? null,
        createdAt: r.created_at,
        retiredAt: r.retired_at ?? null,
        descriptor,
      });
    }
    return out;
  }

  /**
   * Card e8abb985 OL-1 (design §2.1): per-Connector version history and the
   * withdrawn-option catalog, derived from the immutable version rows (no
   * table). Read authority is the route's (the same point read as
   * `GET /services/:id/descriptor`).
   */
  async getOptionHistory(id: string): Promise<{ serviceId: string; slug: string; kind: string } & OptionHistory> {
    const service = await this.getByIdOrSlug(id);
    const stamp = await pool.query(
      `SELECT COUNT(*)::int AS n, MAX(retired_at) AS last_retired
         FROM service_descriptor_versions WHERE service_id = $1`,
      [service.id],
    );
    const key = `${service.currentDescriptorVersion ?? 'none'}:${stamp.rows[0]?.n ?? 0}:${stamp.rows[0]?.last_retired ?? ''}`;
    const cached = this.optionHistoryCache.get(service.id);
    let history: OptionHistory;
    if (cached && cached.key === key) {
      history = cached.history;
    } else {
      const rows = await this.loadVersionsWithBodies(service.id);
      history = buildOptionHistory(rows, service.currentDescriptorVersion ?? null);
      if (this.optionHistoryCache.size >= ServiceRegistry.OPTION_CACHE_LIMIT) {
        const oldest = this.optionHistoryCache.keys().next().value;
        if (oldest !== undefined) this.optionHistoryCache.delete(oldest);
      }
      this.optionHistoryCache.set(service.id, { key, history });
    }
    return { serviceId: service.id, slug: service.slug, kind: service.kind, ...history };
  }

  /**
   * Card e8abb985 OL-1 (design §2.2): diff two stored versions. `to` defaults
   * to the current version and `from` to the version before `to`; `from`
   * absent (to = 1) diffs against nothing (everything added).
   */
  async getDescriptorDiff(
    id: string,
    fromVersion?: number,
    toVersion?: number,
  ): Promise<{ serviceId: string; from: number | null; to: number; diff: DescriptorDiff }> {
    for (const [name, v] of [['from', fromVersion], ['to', toVersion]] as const) {
      if (v === undefined) continue;
      if (!Number.isInteger(v) || v < 1) throw err(400, 'INVALID_QUERY_VALUE', `${name} must be a positive integer`, name);
      refuseVersionPastInteger(v);
    }
    const service = await this.getByIdOrSlug(id);
    const to = toVersion ?? service.currentDescriptorVersion;
    if (to === null || to === undefined) {
      throw err(404, 'DESCRIPTOR_NOT_FOUND', 'This service has no capability descriptor yet');
    }
    const from = fromVersion ?? (to > 1 ? to - 1 : null);
    const wanted = [to, ...(from !== null ? [from] : [])];
    const result = await pool.query(
      `SELECT version, descriptor FROM service_descriptor_versions
        WHERE service_id = $1 AND version = ANY($2::int[])`,
      [service.id, wanted],
    );
    const byVersion = new Map(result.rows.map((r) => [Number(r.version), r.descriptor as ServiceDescriptor]));
    for (const v of wanted) {
      if (!byVersion.has(v)) throw err(404, 'DESCRIPTOR_VERSION_NOT_FOUND', 'No such descriptor version');
    }
    return {
      serviceId: service.id,
      from,
      to,
      diff: diffDescriptors(from !== null ? byVersion.get(from)! : null, byVersion.get(to)!),
    };
  }

  /** Retire a whole service (services:admin). Irreversible (§4.4). */
  async retireService(
    id: string,
    revision: string | undefined,
    actorPrincipalId: string | null,
    options: MutationOptions = {},
    auditActor?: AuditActor,
  ): Promise<ServiceRecord> {
    const { client, owns } = await openMutation(options);
    try {
      const head = await lockService(client, id);
      requireRevision(revision, head);
      refuseRetired(head);
      await lifecyclePolicyService.evaluate(client, {
        action: 'service.retire',
        subject: { kind: 'service', id, revision: head.revision },
        current: { status: head.status },
        proposed: { status: 'retired' },
      });
      const result = await client.query(
        `UPDATE services
         SET status = 'retired', retired_at = NOW(), revision = gen_random_uuid(),
             decision_wake_enabled = FALSE, decision_wake_account_principal_id = NULL,
             updated_by_principal_id = $2, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [id, actorPrincipalId],
      );
      // AZ-S3 (A17.2): retiring a connector-kind row suspends its Connector
      // principal and revokes its credentials in the SAME transaction.
      // (Cache invalidation after commit — B5.)
      if ((result.rows[0]?.kind === 'connector' || result.rows[0]?.kind === 'gateway') && result.rows[0]?.principal_id) {
        if (result.rows[0]?.kind === 'gateway') {
          const { gatewayOboService } = await import('./gateway/GatewayOboService');
          await gatewayOboService.revokeActiveOboByGatewayServiceWithin(client, id, 'gateway service retired');
        }
        await client.query(
          `UPDATE principals SET status = 'disabled' WHERE id = $1 AND status = 'active'`,
          [result.rows[0].principal_id]);
        await client.query(
          `UPDATE principal_credentials
              SET revoked_at = COALESCE(revoked_at, NOW()),
                  metadata = jsonb_set(metadata, '{revoke_reason}', to_jsonb('connector retired (A17.2)'::text))
            WHERE principal_id = $1 AND revoked_at IS NULL`,
          [result.rows[0].principal_id]);
        await client.query(
          `UPDATE connector_pairing_reservations
              SET state = 'cancelled',
                  cancelled_at = COALESCE(cancelled_at, NOW()),
                  cancel_reason = COALESCE(cancel_reason, 'connector_retired')
            WHERE connector_principal_id = $1
              AND state IN ('pending', 'awaiting_approval')`,
          [result.rows[0].principal_id]);
        const retiredBindings = await client.query(
          `UPDATE connector_device_bindings
              SET binding_state = 'retired',
                  revoked_at = COALESCE(revoked_at, NOW()),
                  revoked_reason = COALESCE(revoked_reason, 'connector_retired'),
                  updated_at = NOW()
            WHERE connector_principal_id = $1
              AND binding_state <> 'retired'
          RETURNING device_id`,
          [result.rows[0].principal_id]);
        const affectedDeviceIds = Array.from(new Set(
          retiredBindings.rows.map((r: any) => r.device_id).filter(Boolean).map(String),
        ));
        if (affectedDeviceIds.length > 0) {
          await client.query(
            `UPDATE connector_devices d
                SET retired_at = COALESCE(d.retired_at, NOW()),
                    availability = 'offline',
                    updated_at = NOW()
              WHERE d.id = ANY($1::uuid[])
                AND NOT EXISTS (
                  SELECT 1 FROM connector_device_bindings b
                   WHERE b.device_id = d.id
                     AND b.binding_state IN ('confirmed', 'pending_confirmation', 'stale', 'conflicting')
                     AND b.revoked_at IS NULL
                )`,
            [affectedDeviceIds]);
        }
        await client.query(
          `DELETE FROM connector_health_notice_dismissals WHERE connector_principal_id = $1`,
          [result.rows[0].principal_id]);
        principalService.invalidatePrincipals([String(result.rows[0].principal_id)]);
      }
      if (!options.dryRun) {
        await auditService.record(
          {
            action: 'service.retire',
            actor: auditActor ?? {
              principalId: actorPrincipalId,
              handle: actorPrincipalId || 'unknown',
              authMethod: 'unknown',
              credentialId: null,
            },
            resourceType: 'service',
            resourceId: id,
            metadata: {
              slug: head.slug,
              previousStatus: head.status,
              status: 'retired',
              ...(options.auditMetadata ?? {}),
            },
          },
          client,
        );
      }
      if (owns) await finish(client, options.dryRun);
      if (owns && !options.dryRun && head.decision_wake_enabled) {
        emitDecisionWakeSignal();
      }
      return mapRow(result.rows[0]);
    } catch (e) {
      if (owns) await client.query('ROLLBACK');
      throw e;
    } finally {
      if (owns) client.release();
    }
  }

  /**
   * Retire one descriptor version (services:admin; R5 staged retirement).
   * Existing pins keep resolving; the profile paths refuse retired pins.
   */
  async retireDescriptorVersion(
    id: string,
    version: number,
    actorPrincipalId: string | null,
    options: MutationOptions = {},
    auditActor?: AuditActor,
  ): Promise<DescriptorVersionMeta> {
    if (!Number.isInteger(version) || version < 1) {
      throw err(400, 'INVALID_QUERY_VALUE', 'version must be a positive integer', 'version');
    }
    refuseVersionPastInteger(version);
    const { client, owns } = await openMutation(options);
    try {
      await lockService(client, id);
      const existing = await client.query(
        'SELECT * FROM service_descriptor_versions WHERE service_id = $1 AND version = $2 FOR UPDATE',
        [id, version],
      );
      if (existing.rows.length === 0) {
        throw err(404, 'DESCRIPTOR_VERSION_NOT_FOUND', 'No such descriptor version');
      }
      if (existing.rows[0].retired_at !== null) {
        throw err(409, 'DESCRIPTOR_VERSION_RETIRED', 'This descriptor version is already retired');
      }
      await lifecyclePolicyService.evaluate(client, {
        action: 'service-descriptor.retire',
        subject: { kind: 'service-descriptor', id: `${id}:${version}` },
        current: { serviceId: id, version, retired: false },
        proposed: { serviceId: id, version, retired: true },
      });
      const result = await client.query(
        `UPDATE service_descriptor_versions SET retired_at = NOW()
         WHERE service_id = $1 AND version = $2 RETURNING *`,
        [id, version],
      );
      await client.query(
        `UPDATE services SET revision = gen_random_uuid(), updated_by_principal_id = $2, updated_at = NOW()
         WHERE id = $1`,
        [id, actorPrincipalId],
      );
      if (!options.dryRun) {
        await auditService.record(
          {
            action: 'service.descriptor_retire',
            actor: auditActor ?? {
              principalId: actorPrincipalId,
              handle: actorPrincipalId || 'unknown',
              authMethod: 'unknown',
              credentialId: null,
            },
            resourceType: 'service',
            resourceId: id,
            metadata: {
              version,
              contentHash: result.rows[0]?.content_hash ?? null,
              ...(options.auditMetadata ?? {}),
            },
          },
          client,
        );
      }
      if (owns) await finish(client, options.dryRun);
      if (!options.dryRun) this.optionHistoryCache.delete(id);
      return mapVersionMeta(result.rows[0]);
    } catch (e) {
      if (owns) await client.query('ROLLBACK');
      throw e;
    } finally {
      if (owns) client.release();
    }
  }

  /** Hard removal — the admin verb, never the routine path (§4.4). */
  async delete(id: string, options: MutationOptions = {}, auditActor?: AuditActor): Promise<void> {
    const { client, owns } = await openMutation(options);
    try {
      const current = await lockService(client, id);
      await lifecyclePolicyService.evaluate(client, {
        action: 'service.delete',
        subject: { kind: 'service', id, revision: current.revision },
        current: { status: current.status },
        proposed: null,
      });
      if (current.kind === 'gateway') {
        const { gatewayOboService } = await import('./gateway/GatewayOboService');
        await gatewayOboService.revokeActiveOboByGatewayServiceWithin(client, id, 'gateway service deleted');
      }
      let result;
      try {
        result = await client.query('DELETE FROM services WHERE id = $1 RETURNING id, kind, principal_id', [id]);
      } catch (fkErr: any) {
        if (fkErr?.code === '23503') {
          if (current.kind === 'gateway') {
            throw err(409, 'GATEWAY_HAS_IMMUTABLE_HISTORY', 'A gateway service with immutable audit or task stream history cannot be deleted; retire it instead');
          }
          throw err(409, 'SERVICE_IN_USE', 'This service is still referenced by Tasks or role profiles and cannot be deleted; retire it instead');
        }
        throw fkErr;
      }
      if (result.rows.length === 0) {
        throw err(404, 'SERVICE_NOT_FOUND', 'Service not found');
      }
      // AZ-S3 (A17.2): hard removal terminates the Connector/Gateway principal (the
      // durable A17.10 status — provenance kept) and revokes its
      // credentials in the SAME transaction.
      if ((result.rows[0].kind === 'connector' || result.rows[0].kind === 'gateway') && result.rows[0].principal_id) {
        // A17.10 (review 2fcd548c B6): termination is a SUBTREE act — the
        // Connector's descendant Agents get the durable terminated status
        // and every descendant credential is permanently revoked, in this
        // same transaction.
        await client.query(
          `WITH RECURSIVE subtree AS (
             SELECT id FROM principals WHERE id = $1
             UNION ALL
             SELECT p.id FROM principals p JOIN subtree s ON p.parent_principal_id = s.id
           )
           UPDATE principals SET status = 'terminated', terminated_at = COALESCE(terminated_at, NOW())
            WHERE id IN (SELECT id FROM subtree) AND status <> 'terminated'`,
          [result.rows[0].principal_id]);
        await client.query(
          `WITH RECURSIVE subtree AS (
             SELECT id FROM principals WHERE id = $1
             UNION ALL
             SELECT p.id FROM principals p JOIN subtree s ON p.parent_principal_id = s.id
           )
           UPDATE principal_credentials
              SET revoked_at = COALESCE(revoked_at, NOW()),
                  metadata = jsonb_set(metadata, '{revoke_reason}', to_jsonb('connector deleted (A17.2/A17.10)'::text))
            WHERE principal_id IN (SELECT id FROM subtree) AND revoked_at IS NULL`,
          [result.rows[0].principal_id]);
        const subtreeIds = await client.query(
          `WITH RECURSIVE subtree AS (
             SELECT id FROM principals WHERE id = $1
             UNION ALL
             SELECT p.id FROM principals p JOIN subtree s ON p.parent_principal_id = s.id
           ) SELECT id FROM subtree`,
          [result.rows[0].principal_id]);
        principalService.invalidatePrincipals(subtreeIds.rows.map((r: any) => String(r.id)));
      }
      if (!options.dryRun) {
        await auditService.record(
          {
            action: 'service.delete',
            actor: auditActor ?? {
              principalId: null,
              handle: 'unknown',
              authMethod: 'unknown',
              credentialId: null,
            },
            resourceType: 'service',
            resourceId: id,
            metadata: {
              slug: current.slug,
              previousStatus: current.status,
              kind: current.kind,
              ...(options.auditMetadata ?? {}),
            },
          },
          client,
        );
      }
      if (owns) await finish(client, options.dryRun);
      if (owns && !options.dryRun && current.decision_wake_enabled) {
        emitDecisionWakeSignal();
      }
    } catch (e) {
      if (owns) await client.query('ROLLBACK');
      throw e;
    } finally {
      if (owns) client.release();
    }
  }
}

/** B4 (review 2fcd548c): the ONE connector-handle derivation, shared with
 * migration 097 — plain when it fits VARCHAR(64), truncate+md5 otherwise. */
export function gatewayHandleFor(slug: string): string {
  const plain = 'gateway-' + slug;
  if (plain.length <= 64) return plain;
  const digest = crypto.createHash('md5').update(slug).digest('hex').slice(0, 8);
  return 'gateway-' + slug.slice(0, 47) + '-' + digest;
}

export function connectorHandleFor(slug: string): string {
  const plain = 'connector-' + slug;
  if (plain.length <= 64) return plain;
  const digest = crypto.createHash('md5').update(slug).digest('hex').slice(0, 8);
  return 'connector-' + slug.slice(0, 45) + '-' + digest;
}

export const serviceRegistry = new ServiceRegistry();
