import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { actorFromRequest, filterAuthorizedResources } from '../middleware/sharedAuthorization';
import { filterVisibleReports } from './ReportVisibility';
import { narrowReportAnswer } from '../middleware/taskAnswer';
import { isLoginSessionKind } from '../utils/administratorSession';
import { ADMINISTRATOR_ROLES } from './AuthorizationService';
import { ROOT_SCOPE, scopesSatisfy } from '../utils/scopeMap';
import { stepUpRequiredError, stepUpService } from './StepUpService';
import { auditService } from './AuditService';
import { auditActorFromRequest } from '../utils/auditActor';
import {
  BOARD_BROKER_GRANT_MAX_TTL_SECONDS,
  BOARD_PUBLICATION_AUDIENCE,
  BOARD_PUBLICATION_CAPABILITY_MAX_TTL_SECONDS,
  BOARD_PUBLICATION_PROTOCOL_VERSION,
  BOARD_PUBLICATION_RELEASE_AUTHORIZATION,
  BoardPublicationSignerError,
  boardPublicationSigningConfigured,
  canonicalJson,
  computeCanonicalRequestDigest,
  sha256Hex,
  signBoardBrokerGrant,
  signBoardPublicationCapability,
  signBoardPublicationDecision,
  verifyBoardBrokerGrant,
  verifyBoardPublicationCapability,
  verifyBoardPublicationDecision,
  type BoardDecisionClaims,
  type BoardDecisionKind,
  type BoardObjectKind,
} from './BoardPublicationSigner';
import {
  evaluateObjectPublicationEligibility,
  resolveApprovedCompartment,
  type ApprovedBoardProjection,
  type BoardPublicationDeploymentConfig,
  type Queryable,
} from './BoardPublicationEligibility';

export const BOARD_PUBLICATION_PAGE_MAX = 100;
export const BOARD_PUBLICATION_BATCH_MAX = 25;
export const BOARD_PUBLICATION_RATE_LIMIT_PER_MIN = 240;
export const BOARD_PUBLICATION_CONFIGURE_STEP_UP = 'board.publication.configure';
export const BOARD_PUBLICATION_ROLLBACK_STEP_UP = 'board.publication.rollback';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEPLOYMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export class BoardPublicationError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'BoardPublicationError';
  }
}

export interface BoardPublicationContractResponse {
  protocolVersion: 2;
  audience: 'project';
  releaseAuthorization: 'current';
  deploymentId: string;
  sourceId: string;
  connectorPrincipalId: string;
  policyGeneration: number;
  approvedProjects: Array<{ projectId: string; compartmentId: string }>;
  expiresAt: string;
  capabilityToken: string;
}

export interface BoardPublicationLedgerEntry {
  id: string;
  deploymentId: string;
  kind: BoardObjectKind;
  objectId: string;
  decisionSeq: number;
  decision: BoardDecisionKind;
  projectId: string | null;
  compartmentId: string | null;
  sourceRevision: string;
  payloadDigest: string | null;
  policyGeneration: number;
  removalReason: string | null;
  signedDecision: string;
  outboxState: 'pending' | 'acked';
  createdAt: string;
}

export type BoardBrokerGetOutcome =
  | {
      ok: true;
      deploymentId: string;
      sourceId: string;
      kind: BoardObjectKind;
      objectId: string;
      projectId: string;
      compartmentId: string;
      sourceRevision: string;
      payloadDigest: string;
      authzGeneration: number;
      projection: ApprovedBoardProjection;
    }
  | {
      ok: false;
      refused: 'not_authorized' | 'unavailable';
    };

// Sliding 60-second rate-limit tracker per deploymentId (in-process).
const rateLimitBuckets = new Map<string, number[]>();

export function resetBoardPublicationRateLimiterForTests(): void {
  rateLimitBuckets.clear();
}

export function enforceDeploymentRateLimit(
  deploymentId: string,
  limitPerMin = BOARD_PUBLICATION_RATE_LIMIT_PER_MIN,
  nowMs = Date.now(),
): void {
  const cutoff = nowMs - 60_000;
  const recent = (rateLimitBuckets.get(deploymentId) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= limitPerMin) {
    const oldest = recent[0];
    const retryAfter = Math.max(1, Math.ceil((oldest + 60_000 - nowMs) / 1000));
    rateLimitBuckets.set(deploymentId, recent);
    throw new BoardPublicationError(429, 'RATE_LIMITED', 'Board publication rate limit exceeded', retryAfter);
  }
  recent.push(nowMs);
  rateLimitBuckets.set(deploymentId, recent);
}

function mapDeploymentRow(row: Record<string, unknown>): BoardPublicationDeploymentConfig {
  const approvedRaw = Array.isArray(row.approved_project_ids) ? row.approved_project_ids : [];
  const compRaw = row.compartment_map && typeof row.compartment_map === 'object' && !Array.isArray(row.compartment_map)
    ? (row.compartment_map as Record<string, unknown>)
    : {};
  const compartmentMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(compRaw)) {
    if (typeof v === 'string') compartmentMap[k.toLowerCase()] = v.toLowerCase();
  }
  return {
    deploymentId: String(row.deployment_id),
    sourceId: String(row.source_id).toLowerCase(),
    connectorPrincipalId: String(row.connector_principal_id).toLowerCase(),
    brokerServiceId: row.broker_service_id ? String(row.broker_service_id).toLowerCase() : null,
    enabled: Boolean(row.enabled),
    policyGeneration: Number(row.policy_generation ?? 1),
    authzGeneration: Number(row.authz_generation ?? 1),
    approvedProjectIds: approvedRaw.map((id) => String(id).toLowerCase()),
    compartmentMap,
    capabilityTtlSeconds: Math.min(
      Math.max(5, Number(row.capability_ttl_seconds ?? BOARD_PUBLICATION_CAPABILITY_MAX_TTL_SECONDS)),
      BOARD_PUBLICATION_CAPABILITY_MAX_TTL_SECONDS,
    ),
    grantTtlSeconds: Math.min(
      Math.max(1, Number(row.grant_ttl_seconds ?? BOARD_BROKER_GRANT_MAX_TTL_SECONDS)),
      BOARD_BROKER_GRANT_MAX_TTL_SECONDS,
    ),
  };
}

function isAdministratorLoginSession(req: AuthRequest): boolean {
  const actor = req.authorizationActor ?? actorFromRequest(req);
  if (!actor.authenticated || !actor.principalId || actor.suppressAdministratorArm) return false;
  if (req.authMethod && !isLoginSessionKind(req.authMethod)) return false;
  if (scopesSatisfy(actor.scopes ?? null, ROOT_SCOPE)) return true;
  if (!actor.delegation?.links?.length && ADMINISTRATOR_ROLES.has(String(actor.role ?? '').toLowerCase())) {
    return true;
  }
  return false;
}

function isAdministratorOrRoot(req: AuthRequest): boolean {
  const actor = req.authorizationActor ?? actorFromRequest(req);
  if (!actor.authenticated || !actor.principalId || actor.suppressAdministratorArm) return false;
  if (scopesSatisfy(actor.scopes ?? null, ROOT_SCOPE)) return true;
  return !actor.delegation?.links?.length && ADMINISTRATOR_ROLES.has(String(actor.role ?? '').toLowerCase());
}

function assertConnectorOrAdminStanding(req: AuthRequest, config: BoardPublicationDeploymentConfig): void {
  const actor = req.authorizationActor ?? actorFromRequest(req);
  if (!actor.authenticated || !actor.principalId) {
    throw new BoardPublicationError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  if (isAdministratorOrRoot(req)) return;
  if (actor.principalId.toLowerCase() === config.connectorPrincipalId.toLowerCase()) {
    const links = actor.delegation?.links ?? [];
    if (links.some((l) => l.legacyIdentity)) {
      throw new BoardPublicationError(403, 'AMBIGUOUS_IDENTITY', 'Legacy identity cannot hold Board publication capability');
    }
    return;
  }
  throw new BoardPublicationError(403, 'FORBIDDEN', 'Caller is not authorized for this Board publication deployment');
}

function mapLedgerRow(row: Record<string, unknown>): BoardPublicationLedgerEntry {
  return {
    id: String(row.id),
    deploymentId: String(row.deployment_id),
    kind: row.object_kind as BoardObjectKind,
    objectId: String(row.object_id).toLowerCase(),
    decisionSeq: Number(row.decision_seq),
    decision: row.decision as BoardDecisionKind,
    projectId: row.project_id ? String(row.project_id).toLowerCase() : null,
    compartmentId: row.compartment_id ? String(row.compartment_id).toLowerCase() : null,
    sourceRevision: String(row.source_revision),
    payloadDigest: row.payload_digest ? String(row.payload_digest) : null,
    policyGeneration: Number(row.policy_generation),
    removalReason: row.removal_reason ? String(row.removal_reason) : null,
    signedDecision: String(row.signed_decision),
    outboxState: (row.outbox_state as 'pending' | 'acked') ?? 'pending',
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export class BoardPublicationService {
  constructor(private readonly db: { query: Queryable['query']; connect: () => Promise<PoolClient> } = pool) {}

  async getDeployment(deploymentId: string, q: Queryable = this.db): Promise<BoardPublicationDeploymentConfig | null> {
    if (!DEPLOYMENT_ID_RE.test(deploymentId)) return null;
    const res = await q.query(
      `SELECT d.*
         FROM board_publication_deployments d
         JOIN services s ON s.id = d.source_id
        WHERE d.deployment_id = $1
          AND s.retired_at IS NULL
          AND s.status <> 'retired'`,
      [deploymentId],
    );
    if (res.rows.length === 0) return null;
    return mapDeploymentRow(res.rows[0] as Record<string, unknown>);
  }

  /**
   * Aggregate-only posture read (no private item IDs, no cross-deployment leakage).
   * Always returns state='off' when no deployment is enabled.
   */
  async getAggregateStatus(req: AuthRequest, q: Queryable = this.db): Promise<{
    protocolVersion: 2;
    audience: 'project';
    releaseAuthorization: 'current';
    enabled: boolean;
    state: 'off' | 'active' | 'unavailable';
    activeDeployments: number;
    approvedProjectsCount: number;
    pendingOutboxCount: number;
    lastSuccessfulSyncAt: string | null;
  }> {
    const actor = req.authorizationActor ?? actorFromRequest(req);
    if (!actor.authenticated || !actor.principalId) {
      throw new BoardPublicationError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const admin = isAdministratorOrRoot(req);
    if (!admin) {
      // Non-admin callers only see aggregate status for deployments where they are the registered connector, else off.
      const res = await q.query(
        `SELECT COUNT(*) FILTER (WHERE enabled = TRUE AND connector_principal_id = $1::uuid) AS active_count,
                COALESCE(SUM(cardinality(approved_project_ids)) FILTER (WHERE enabled = TRUE AND connector_principal_id = $1::uuid), 0) AS proj_count
           FROM board_publication_deployments`,
        [actor.principalId],
      );
      const activeCount = Number(res.rows[0]?.active_count ?? 0);
      const signingOk = boardPublicationSigningConfigured();
      return {
        protocolVersion: BOARD_PUBLICATION_PROTOCOL_VERSION,
        audience: BOARD_PUBLICATION_AUDIENCE,
        releaseAuthorization: BOARD_PUBLICATION_RELEASE_AUTHORIZATION,
        enabled: activeCount > 0 && signingOk,
        state: activeCount === 0 ? 'off' : signingOk ? 'active' : 'unavailable',
        activeDeployments: activeCount,
        approvedProjectsCount: Number(res.rows[0]?.proj_count ?? 0),
        pendingOutboxCount: 0,
        lastSuccessfulSyncAt: null,
      };
    }

    const depRes = await q.query(
      `SELECT COUNT(*) FILTER (WHERE enabled = TRUE) AS active_count,
              COALESCE(SUM(cardinality(approved_project_ids)) FILTER (WHERE enabled = TRUE), 0) AS proj_count,
              MAX(last_successful_sync_at) FILTER (WHERE enabled = TRUE) AS last_sync
         FROM board_publication_deployments`,
    );
    const activeCount = Number(depRes.rows[0]?.active_count ?? 0);
    const pendingRes = await q.query(
      `SELECT COUNT(*) AS pending_count
         FROM board_publication_ledger l
         JOIN board_publication_deployments d ON d.deployment_id = l.deployment_id
        WHERE d.enabled = TRUE AND l.outbox_state = 'pending'`,
    );
    const signingOk = boardPublicationSigningConfigured();
    const lastSyncRaw = depRes.rows[0]?.last_sync;
    return {
      protocolVersion: BOARD_PUBLICATION_PROTOCOL_VERSION,
      audience: BOARD_PUBLICATION_AUDIENCE,
      releaseAuthorization: BOARD_PUBLICATION_RELEASE_AUTHORIZATION,
      enabled: activeCount > 0 && signingOk,
      state: activeCount === 0 ? 'off' : signingOk ? 'active' : 'unavailable',
      activeDeployments: activeCount,
      approvedProjectsCount: Number(depRes.rows[0]?.proj_count ?? 0),
      pendingOutboxCount: Number(pendingRes.rows[0]?.pending_count ?? 0),
      lastSuccessfulSyncAt: lastSyncRaw ? new Date(String(lastSyncRaw)).toISOString() : null,
    };
  }

  /**
   * Issue v2 publication capability for a registered, active pilot deployment.
   * Version 1 is NEVER advertised; inactive/disabled deployments answer 404.
   */
  async issueCapabilityContract(
    req: AuthRequest,
    input: { deploymentId?: string; issuer: string },
    q: Queryable = this.db,
  ): Promise<BoardPublicationContractResponse> {
    if (!input.deploymentId || !DEPLOYMENT_ID_RE.test(input.deploymentId)) {
      throw new BoardPublicationError(404, 'BOARD_PUBLICATION_INACTIVE', 'Board publication contract is unavailable');
    }
    const config = await this.getDeployment(input.deploymentId, q);
    if (!config || !config.enabled) {
      throw new BoardPublicationError(404, 'BOARD_PUBLICATION_INACTIVE', 'Board publication contract is inactive');
    }
    assertConnectorOrAdminStanding(req, config);
    enforceDeploymentRateLimit(config.deploymentId);
    if (!boardPublicationSigningConfigured()) {
      throw new BoardPublicationError(503, 'SIGNING_UNAVAILABLE', 'Board publication signing authorities are not configured');
    }

    // Intersect approved UUIDs with active projects and valid same-project compartment mappings.
    const approvedIds = config.approvedProjectIds.filter((pid) => resolveApprovedCompartment(config, pid) !== null);
    let activeProjectIds: string[] = [];
    if (approvedIds.length > 0) {
      const projRes = await q.query(
        `SELECT id::text AS id FROM projects WHERE id = ANY($1::uuid[]) AND status = 'active' ORDER BY id`,
        [approvedIds],
      );
      activeProjectIds = (projRes.rows as Array<{ id: string }>).map((r) => r.id.toLowerCase());
    }
    const approvedProjects = activeProjectIds.map((projectId) => ({
      projectId,
      compartmentId: projectId,
    }));

    const { token, claims } = signBoardPublicationCapability({
      issuer: input.issuer,
      sourceId: config.sourceId,
      deploymentId: config.deploymentId,
      connectorPrincipalId: config.connectorPrincipalId,
      policyGeneration: config.policyGeneration,
      approvedProjects,
      ttlSeconds: config.capabilityTtlSeconds,
    });

    return {
      protocolVersion: BOARD_PUBLICATION_PROTOCOL_VERSION,
      audience: BOARD_PUBLICATION_AUDIENCE,
      releaseAuthorization: BOARD_PUBLICATION_RELEASE_AUTHORIZATION,
      deploymentId: config.deploymentId,
      sourceId: config.sourceId,
      connectorPrincipalId: config.connectorPrincipalId,
      policyGeneration: config.policyGeneration,
      approvedProjects,
      expiresAt: new Date(claims.exp * 1000).toISOString(),
      capabilityToken: token,
    };
  }

  private assertValidCapability(
    capabilityToken: unknown,
    config: BoardPublicationDeploymentConfig,
    issuer?: string,
  ) {
    try {
      return verifyBoardPublicationCapability(capabilityToken, {
        issuer,
        sourceId: config.sourceId,
        deploymentId: config.deploymentId,
        connectorPrincipalId: config.connectorPrincipalId,
        minPolicyGeneration: config.policyGeneration,
      });
    } catch (e) {
      if (e instanceof BoardPublicationSignerError) {
        throw new BoardPublicationError(403, e.code, e.message);
      }
      throw e;
    }
  }

  private async insertLedgerAndUpdateHead(
    client: PoolClient,
    input: {
      config: BoardPublicationDeploymentConfig;
      issuer: string;
      kind: BoardObjectKind;
      objectId: string;
      decisionSeq: number;
      decision: BoardDecisionKind;
      projectId: string | null;
      compartmentId: string | null;
      sourceRevision: string;
      payloadDigest: string | null;
      removalReason?: string | null;
    },
  ): Promise<BoardPublicationLedgerEntry> {
    const { token } = signBoardPublicationDecision({
      issuer: input.issuer,
      sourceId: input.config.sourceId,
      deploymentId: input.config.deploymentId,
      connectorPrincipalId: input.config.connectorPrincipalId,
      policyGeneration: input.config.policyGeneration,
      kind: input.kind,
      objectId: input.objectId,
      decision: input.decision,
      decisionSeq: input.decisionSeq,
      projectId: input.projectId,
      compartmentId: input.compartmentId,
      sourceRevision: input.sourceRevision,
      payloadDigest: input.payloadDigest,
      removalReason: input.removalReason ?? null,
    });

    const ledgerRes = await client.query(
      `INSERT INTO board_publication_ledger (
         deployment_id, object_kind, object_id, decision_seq, decision,
         project_id, compartment_id, source_revision, payload_digest,
         policy_generation, removal_reason, signed_decision
       ) VALUES ($1, $2, $3::uuid, $4, $5, $6::uuid, $7::uuid, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        input.config.deploymentId,
        input.kind,
        input.objectId,
        input.decisionSeq,
        input.decision,
        input.projectId,
        input.compartmentId,
        input.sourceRevision,
        input.payloadDigest,
        input.config.policyGeneration,
        input.removalReason ?? null,
        token,
      ],
    );

    await client.query(
      `INSERT INTO board_publication_heads (
         deployment_id, object_kind, object_id, last_decision_seq, last_decision,
         project_id, compartment_id, source_revision, payload_digest, policy_generation, updated_at
       ) VALUES ($1, $2, $3::uuid, $4, $5, $6::uuid, $7::uuid, $8, $9, $10, NOW())
       ON CONFLICT (deployment_id, object_kind, object_id) DO UPDATE SET
         last_decision_seq = EXCLUDED.last_decision_seq,
         last_decision = EXCLUDED.last_decision,
         project_id = EXCLUDED.project_id,
         compartment_id = EXCLUDED.compartment_id,
         source_revision = EXCLUDED.source_revision,
         payload_digest = EXCLUDED.payload_digest,
         policy_generation = EXCLUDED.policy_generation,
         updated_at = NOW()`,
      [
        input.config.deploymentId,
        input.kind,
        input.objectId,
        input.decisionSeq,
        input.decision,
        input.projectId,
        input.compartmentId,
        input.sourceRevision,
        input.payloadDigest,
        input.config.policyGeneration,
      ],
    );

    return mapLedgerRow(ledgerRes.rows[0] as Record<string, unknown>);
  }

  /**
   * Evaluate live authoritative eligibility for one object and persist the
   * resulting publish / move-withdraw / withdraw decision in the ledger.
   * Safe after deletion or move: uses retained head placement for signed withdrawals.
   */
  async evaluateAndRecordPointDecision(
    input: {
      deploymentId: string;
      kind: BoardObjectKind;
      objectId: string;
      issuer: string;
    },
  ): Promise<{
    entry: BoardPublicationLedgerEntry;
    projection: ApprovedBoardProjection | null;
  }> {
    const objectId = input.objectId.toLowerCase();
    if (!UUID_RE.test(objectId)) {
      throw new BoardPublicationError(400, 'INVALID_OBJECT_ID', 'objectId must be a UUID');
    }
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const config = await this.getDeployment(input.deploymentId, client);
      if (!config || !config.enabled) {
        throw new BoardPublicationError(404, 'BOARD_PUBLICATION_INACTIVE', 'Board publication deployment is inactive');
      }
      if (!boardPublicationSigningConfigured()) {
        throw new BoardPublicationError(503, 'SIGNING_UNAVAILABLE', 'Board publication signing authorities are not configured');
      }

      const headRes = await client.query(
        `SELECT * FROM board_publication_heads
          WHERE deployment_id = $1 AND object_kind = $2 AND object_id = $3::uuid
          FOR UPDATE`,
        [config.deploymentId, input.kind, objectId],
      );
      const head = headRes.rows[0] as Record<string, unknown> | undefined;
      let nextSeq = head ? Number(head.last_decision_seq) + 1 : 1;

      const eligibility = await evaluateObjectPublicationEligibility(input.kind, objectId, config, client);

      // Move rule: if previously published in project A and now either ineligible or in project B,
      // emit a signed withdrawal for placement A BEFORE any new publication into B.
      if (head && head.last_decision === 'publish') {
        const prevProjectId = head.project_id ? String(head.project_id).toLowerCase() : null;
        if (!eligibility.eligible) {
          const withdrawn = await this.insertLedgerAndUpdateHead(client, {
            config,
            issuer: input.issuer,
            kind: input.kind,
            objectId,
            decisionSeq: nextSeq,
            decision: 'withdraw',
            projectId: prevProjectId,
            compartmentId: prevProjectId,
            sourceRevision: eligibility.sourceRevision,
            payloadDigest: null,
            removalReason: eligibility.reason,
          });
          await client.query('COMMIT');
          return { entry: withdrawn, projection: null };
        }
        if (prevProjectId && prevProjectId !== eligibility.projectId) {
          await this.insertLedgerAndUpdateHead(client, {
            config,
            issuer: input.issuer,
            kind: input.kind,
            objectId,
            decisionSeq: nextSeq,
            decision: 'withdraw',
            projectId: prevProjectId,
            compartmentId: prevProjectId,
            sourceRevision: sha256Hex(canonicalJson({ movedFrom: prevProjectId, to: eligibility.projectId, seq: nextSeq })),
            payloadDigest: null,
            removalReason: 'moved',
          });
          nextSeq += 1;
        } else if (
          String(head.source_revision) === eligibility.sourceRevision
          && String(head.payload_digest ?? '') === eligibility.payloadDigest
        ) {
          // Unchanged replay: return existing latest ledger entry idempotently.
          const latestRes = await client.query(
            `SELECT * FROM board_publication_ledger
              WHERE deployment_id = $1 AND object_kind = $2 AND object_id = $3::uuid AND decision_seq = $4`,
            [config.deploymentId, input.kind, objectId, Number(head.last_decision_seq)],
          );
          await client.query('COMMIT');
          return {
            entry: mapLedgerRow(latestRes.rows[0] as Record<string, unknown>),
            projection: eligibility.projection,
          };
        }
      }

      if (!eligibility.eligible) {
        if (head && head.last_decision === 'withdraw') {
          const latestRes = await client.query(
            `SELECT * FROM board_publication_ledger
              WHERE deployment_id = $1 AND object_kind = $2 AND object_id = $3::uuid AND decision_seq = $4`,
            [config.deploymentId, input.kind, objectId, Number(head.last_decision_seq)],
          );
          await client.query('COMMIT');
          return {
            entry: mapLedgerRow(latestRes.rows[0] as Record<string, unknown>),
            projection: null,
          };
        }
        const withdrawn = await this.insertLedgerAndUpdateHead(client, {
          config,
          issuer: input.issuer,
          kind: input.kind,
          objectId,
          decisionSeq: nextSeq,
          decision: 'withdraw',
          projectId: eligibility.currentProjectId,
          compartmentId: null,
          sourceRevision: eligibility.sourceRevision,
          payloadDigest: null,
          removalReason: eligibility.reason,
        });
        await client.query('COMMIT');
        return { entry: withdrawn, projection: null };
      }

      const published = await this.insertLedgerAndUpdateHead(client, {
        config,
        issuer: input.issuer,
        kind: input.kind,
        objectId,
        decisionSeq: nextSeq,
        decision: 'publish',
        projectId: eligibility.projectId,
        compartmentId: eligibility.compartmentId,
        sourceRevision: eligibility.sourceRevision,
        payloadDigest: eligibility.payloadDigest,
      });
      await client.query('COMMIT');
      return { entry: published, projection: eligibility.projection };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Authenticated point-decision read (used by connector and reconciliation,
   * returns signed withdrawal even after the underlying Task/Report is deleted).
   */
  async getPointDecision(
    req: AuthRequest,
    input: {
      deploymentId: string;
      kind: BoardObjectKind;
      objectId: string;
      capabilityToken: unknown;
      issuer: string;
    },
  ): Promise<{
    protocolVersion: 2;
    boardPublication: BoardPublicationLedgerEntry;
    projection: ApprovedBoardProjection | null;
  }> {
    const config = await this.getDeployment(input.deploymentId);
    if (!config || !config.enabled) {
      throw new BoardPublicationError(404, 'BOARD_PUBLICATION_INACTIVE', 'Board publication deployment is inactive');
    }
    assertConnectorOrAdminStanding(req, config);
    enforceDeploymentRateLimit(config.deploymentId);
    this.assertValidCapability(input.capabilityToken, config, input.issuer);
    const result = await this.evaluateAndRecordPointDecision({
      deploymentId: config.deploymentId,
      kind: input.kind,
      objectId: input.objectId,
      issuer: input.issuer,
    });
    return {
      protocolVersion: BOARD_PUBLICATION_PROTOCOL_VERSION,
      boardPublication: result.entry,
      projection: result.projection,
    };
  }

  /**
   * Consumer-side atomic ordering / idempotency guard for mirror head commits:
   * - Exact (decisionSeq, decision, projectId, sourceRevision, payloadDigest) replay is idempotent.
   * - Lower decisionSeq or conflicting repeat at same decisionSeq is refused.
   */
  verifyAndOrderDecisionForCommit(
    signedDecisionToken: string,
    expected: {
      issuer?: string;
      sourceId: string;
      deploymentId: string;
      existingHead?: {
        decisionSeq: number;
        decision: BoardDecisionKind;
        projectId: string | null;
        sourceRevision: string;
        payloadDigest: string | null;
      } | null;
    },
  ): { status: 'apply' | 'idempotent'; claims: BoardDecisionClaims } {
    const claims = verifyBoardPublicationDecision(signedDecisionToken, {
      issuer: expected.issuer,
      sourceId: expected.sourceId,
      deploymentId: expected.deploymentId,
    });
    const head = expected.existingHead ?? null;
    if (!head) {
      return { status: 'apply', claims };
    }
    if (claims.decisionSeq < head.decisionSeq) {
      throw new BoardPublicationError(
        409,
        'STALE_OR_CONFLICTING_DECISION',
        `decisionSeq ${claims.decisionSeq} precedes committed head ${head.decisionSeq}`,
      );
    }
    if (claims.decisionSeq === head.decisionSeq) {
      const same =
        claims.decision === head.decision
        && claims.projectId === head.projectId
        && claims.sourceRevision === head.sourceRevision
        && claims.payloadDigest === head.payloadDigest;
      if (!same) {
        throw new BoardPublicationError(
          409,
          'STALE_OR_CONFLICTING_DECISION',
          `conflicting repeat at decisionSeq ${claims.decisionSeq}`,
        );
      }
      return { status: 'idempotent', claims };
    }
    return { status: 'apply', claims };
  }

  /**
   * Bounded reconciliation & catch-up (page <= 100, batch <= 25).
   * Preserves cursor on invalid/expired capability without mutating state.
   */
  async reconcileDeployment(
    req: AuthRequest,
    input: {
      deploymentId: string;
      capabilityToken: unknown;
      afterSeq?: number;
      limit?: number;
      knownRefs?: Array<{ kind: BoardObjectKind; objectId: string }>;
      issuer: string;
    },
  ): Promise<{
    protocolVersion: 2;
    deploymentId: string;
    cursorSeq: number;
    nextCursorSeq: number;
    truncated: boolean;
    decisions: Array<{ decision: BoardPublicationLedgerEntry; projection: ApprovedBoardProjection | null }>;
  }> {
    const config = await this.getDeployment(input.deploymentId);
    if (!config || !config.enabled) {
      throw new BoardPublicationError(404, 'BOARD_PUBLICATION_INACTIVE', 'Board publication deployment is inactive');
    }
    assertConnectorOrAdminStanding(req, config);
    enforceDeploymentRateLimit(config.deploymentId);
    this.assertValidCapability(input.capabilityToken, config, input.issuer);

    const afterSeq = Math.max(0, Math.trunc(input.afterSeq ?? 0));
    const requestedLimit = Math.trunc(input.limit ?? BOARD_PUBLICATION_PAGE_MAX);
    if (requestedLimit < 1 || requestedLimit > BOARD_PUBLICATION_PAGE_MAX) {
      throw new BoardPublicationError(400, 'INVALID_PAGE_LIMIT', `limit must be between 1 and ${BOARD_PUBLICATION_PAGE_MAX}`);
    }
    const knownRefs = input.knownRefs ?? [];
    if (knownRefs.length > BOARD_PUBLICATION_BATCH_MAX) {
      throw new BoardPublicationError(400, 'BATCH_TOO_LARGE', `knownRefs batch exceeds cap of ${BOARD_PUBLICATION_BATCH_MAX}`);
    }

    const refreshed = new Map<string, ApprovedBoardProjection | null>();
    for (const ref of knownRefs) {
      if (ref.kind !== 'task' && ref.kind !== 'report' && ref.kind !== 'project') {
        throw new BoardPublicationError(400, 'INVALID_OBJECT_KIND', 'kind must be task, report, or project');
      }
      const res = await this.evaluateAndRecordPointDecision({
        deploymentId: config.deploymentId,
        kind: ref.kind,
        objectId: ref.objectId,
        issuer: input.issuer,
      });
      refreshed.set(`${res.entry.kind}:${res.entry.objectId}:${res.entry.decisionSeq}`, res.projection);
    }

    const ledgerRes = await this.db.query(
      `SELECT * FROM board_publication_ledger
        WHERE deployment_id = $1 AND decision_seq > $2
        ORDER BY decision_seq ASC, created_at ASC
        LIMIT $3`,
      [config.deploymentId, afterSeq, requestedLimit + 1],
    );
    const hasMore = ledgerRes.rows.length > requestedLimit;
    const rows = ledgerRes.rows.slice(0, requestedLimit).map((r) => mapLedgerRow(r as Record<string, unknown>));

    const decisions: Array<{ decision: BoardPublicationLedgerEntry; projection: ApprovedBoardProjection | null }> = [];
    for (const entry of rows) {
      let projection: ApprovedBoardProjection | null = null;
      if (entry.decision === 'publish') {
        const key = `${entry.kind}:${entry.objectId}:${entry.decisionSeq}`;
        if (refreshed.has(key)) {
          projection = refreshed.get(key) ?? null;
        } else {
          const check = await evaluateObjectPublicationEligibility(entry.kind, entry.objectId, config, this.db);
          projection = check.eligible && check.sourceRevision === entry.sourceRevision ? check.projection : null;
        }
      }
      decisions.push({ decision: entry, projection });
    }

    const nextCursorSeq = rows.length > 0 ? Math.max(...rows.map((r) => r.decisionSeq)) : afterSeq;
    return {
      protocolVersion: BOARD_PUBLICATION_PROTOCOL_VERSION,
      deploymentId: config.deploymentId,
      cursorSeq: afterSeq,
      nextCursorSeq,
      truncated: hasMore,
      decisions,
    };
  }

  async ackDecisions(
    req: AuthRequest,
    input: { deploymentId: string; capabilityToken: unknown; decisionIds: string[]; issuer: string },
  ): Promise<{ acked: number }> {
    const config = await this.getDeployment(input.deploymentId);
    if (!config || !config.enabled) {
      throw new BoardPublicationError(404, 'BOARD_PUBLICATION_INACTIVE', 'Board publication deployment is inactive');
    }
    assertConnectorOrAdminStanding(req, config);
    enforceDeploymentRateLimit(config.deploymentId);
    this.assertValidCapability(input.capabilityToken, config, input.issuer);
    const ids = [...new Set(input.decisionIds.filter((id) => UUID_RE.test(id)))];
    if (ids.length === 0) return { acked: 0 };
    if (ids.length > BOARD_PUBLICATION_PAGE_MAX) {
      throw new BoardPublicationError(400, 'BATCH_TOO_LARGE', `cannot ack more than ${BOARD_PUBLICATION_PAGE_MAX} decisions`);
    }
    const upd = await this.db.query(
      `UPDATE board_publication_ledger
          SET outbox_state = 'acked'
        WHERE deployment_id = $1 AND id = ANY($2::uuid[]) AND outbox_state = 'pending'
        RETURNING id`,
      [config.deploymentId, ids],
    );
    await this.db.query(
      `UPDATE board_publication_deployments SET last_successful_sync_at = NOW(), updated_at = NOW() WHERE deployment_id = $1`,
      [config.deploymentId],
    );
    return { acked: upd.rows.length };
  }

  /**
   * Current-reader recheck + single-use 5s broker grant + serialized final
   * egress gate for mirrored Board point-gets. Fails closed on any ambiguity,
   * stale revision, revocation, withdrawal, or replay.
   */
  async executeBrokerPointGet(
    req: AuthRequest,
    input: {
      deploymentId: string;
      kind: BoardObjectKind;
      objectId: string;
      issuer: string;
      expectedRevision?: string;
    },
  ): Promise<BoardBrokerGetOutcome> {
    const actor = req.authorizationActor ?? actorFromRequest(req);
    if (!actor.authenticated || !actor.principalId) {
      return { ok: false, refused: 'not_authorized' };
    }
    if (actor.delegation?.links?.some((l) => l.legacyIdentity)) {
      return { ok: false, refused: 'not_authorized' };
    }
    const requiredObjectScope = input.kind === 'task'
      ? 'tasks:read'
      : input.kind === 'report'
        ? 'reports:read'
        : 'projects:read';
    if (
      !scopesSatisfy(actor.scopes ?? null, 'knowledge-contents:read')
      || !scopesSatisfy(actor.scopes ?? null, requiredObjectScope)
    ) {
      return { ok: false, refused: 'not_authorized' };
    }
    const objectId = input.objectId.toLowerCase();
    if (!UUID_RE.test(objectId)) {
      return { ok: false, refused: 'not_authorized' };
    }
    if (!boardPublicationSigningConfigured()) {
      return { ok: false, refused: 'unavailable' };
    }

    const config = await this.getDeployment(input.deploymentId);
    if (!config || !config.enabled) {
      return { ok: false, refused: 'not_authorized' };
    }

    // Step 1: check mirror head + current reader authorization + live eligibility.
    const headRes = await this.db.query(
      `SELECT * FROM board_publication_heads
        WHERE deployment_id = $1 AND object_kind = $2 AND object_id = $3::uuid`,
      [config.deploymentId, input.kind, objectId],
    );
    const head = headRes.rows[0] as Record<string, unknown> | undefined;
    if (!head || head.last_decision !== 'publish') {
      return { ok: false, refused: 'not_authorized' };
    }
    const headProjectId = head.project_id ? String(head.project_id).toLowerCase() : null;
    if (!headProjectId || resolveApprovedCompartment(config, headProjectId) !== headProjectId) {
      return { ok: false, refused: 'not_authorized' };
    }
    if (input.expectedRevision && input.expectedRevision !== String(head.source_revision)) {
      return { ok: false, refused: 'not_authorized' };
    }

    const readerAllowed = await this.verifyCurrentReaderObjectAccess(req, input.kind, objectId, this.db);
    if (!readerAllowed) {
      return { ok: false, refused: 'not_authorized' };
    }

    const preEligibility = await evaluateObjectPublicationEligibility(input.kind, objectId, config, this.db);
    if (
      !preEligibility.eligible
      || preEligibility.projectId !== headProjectId
      || preEligibility.sourceRevision !== String(head.source_revision)
    ) {
      return { ok: false, refused: 'not_authorized' };
    }

    // Step 2: mint single-use 5s Broker Release Grant bound to canonical request digest & authzGeneration.
    const requestDigest = computeCanonicalRequestDigest({
      operation: 'get',
      ref: `${input.kind}:${objectId}`,
      deploymentId: config.deploymentId,
      sourceId: config.sourceId,
      projection: Object.keys(preEligibility.projection).sort(),
      limit: 1,
    });
    const brokerAudience = config.brokerServiceId ?? config.sourceId;
    const delegationChain = actor.delegation?.links?.map((l) => l.principalId) ?? null;
    const { token: grantToken, claims: grantClaims } = signBoardBrokerGrant({
      issuer: input.issuer,
      audience: brokerAudience,
      deploymentId: config.deploymentId,
      sourceId: config.sourceId,
      operation: 'get',
      callerPrincipalId: actor.principalId,
      delegationChain,
      requestDigest,
      authorizedPairs: [
        {
          kind: input.kind,
          objectId,
          projectId: preEligibility.projectId,
          compartmentId: preEligibility.compartmentId,
          sourceRevision: preEligibility.sourceRevision,
        },
      ],
      authzGeneration: config.authzGeneration,
      policyGeneration: config.policyGeneration,
      ttlSeconds: config.grantTtlSeconds,
    });

    await this.db.query(
      `INSERT INTO board_publication_nonces (nonce, deployment_id, expires_at)
       VALUES ($1, $2, $3)`,
      [grantClaims.nonce, config.deploymentId, new Date(grantClaims.exp * 1000).toISOString()],
    );

    return this.verifyGrantConsumeNonceAndFinalGate(req, {
      grantToken,
      deploymentId: config.deploymentId,
      sourceId: config.sourceId,
      brokerAudience,
      kind: input.kind,
      objectId,
      requestDigest,
      issuer: input.issuer,
    });
  }

  /**
   * Verifies broker grant against broker public keys ONLY, atomically consumes
   * the single-use nonce, and executes the serialized final egress gate.
   */
  async verifyGrantConsumeNonceAndFinalGate(
    req: AuthRequest,
    input: {
      grantToken: string;
      deploymentId: string;
      sourceId: string;
      brokerAudience: string;
      kind: BoardObjectKind;
      objectId: string;
      requestDigest: string;
      issuer?: string;
    },
  ): Promise<BoardBrokerGetOutcome> {
    let grant;
    try {
      grant = verifyBoardBrokerGrant(input.grantToken, {
        issuer: input.issuer,
        audience: input.brokerAudience,
        deploymentId: input.deploymentId,
        sourceId: input.sourceId,
        operation: 'get',
        requestDigest: input.requestDigest,
      });
    } catch {
      return { ok: false, refused: 'not_authorized' };
    }

    const pair = grant.authorizedPairs.find(
      (p) => p.kind === input.kind && p.objectId === input.objectId.toLowerCase(),
    );
    if (!pair) {
      return { ok: false, refused: 'not_authorized' };
    }

    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '250ms'");

      // Single-use nonce atomic consume (prevents replay even on concurrent requests).
      const nonceRes = await client.query(
        `UPDATE board_publication_nonces
            SET consumed_at = NOW()
          WHERE nonce = $1
            AND deployment_id = $2
            AND consumed_at IS NULL
            AND expires_at > NOW()
          RETURNING nonce`,
        [grant.nonce, input.deploymentId],
      );
      if (nonceRes.rows.length !== 1) {
        await client.query('ROLLBACK');
        return { ok: false, refused: 'not_authorized' };
      }

      // Final egress gate: serialize against authority mutations via deployment guard lock.
      const guardRes = await client.query(
        `SELECT * FROM board_publication_deployments
          WHERE deployment_id = $1
          FOR SHARE`,
        [input.deploymentId],
      );
      if (guardRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return { ok: false, refused: 'not_authorized' };
      }
      const liveConfig = mapDeploymentRow(guardRes.rows[0] as Record<string, unknown>);
      if (
        !liveConfig.enabled
        || liveConfig.authzGeneration !== grant.authzGeneration
        || liveConfig.policyGeneration !== grant.policyGeneration
        || resolveApprovedCompartment(liveConfig, pair.projectId) !== pair.compartmentId
      ) {
        await client.query('ROLLBACK');
        return { ok: false, refused: 'not_authorized' };
      }

      // Re-verify head and current reader access against fresh primary state inside the guard.
      const headRes = await client.query(
        `SELECT last_decision, project_id::text AS project_id, source_revision
           FROM board_publication_heads
          WHERE deployment_id = $1 AND object_kind = $2 AND object_id = $3::uuid`,
        [input.deploymentId, input.kind, input.objectId.toLowerCase()],
      );
      const liveHead = headRes.rows[0] as Record<string, unknown> | undefined;
      if (
        !liveHead
        || liveHead.last_decision !== 'publish'
        || String(liveHead.project_id ?? '').toLowerCase() !== pair.projectId
        || String(liveHead.source_revision) !== pair.sourceRevision
      ) {
        await client.query('ROLLBACK');
        return { ok: false, refused: 'not_authorized' };
      }

      const stillAllowed = await this.verifyCurrentReaderObjectAccess(req, input.kind, input.objectId.toLowerCase(), client);
      if (!stillAllowed) {
        await client.query('ROLLBACK');
        return { ok: false, refused: 'not_authorized' };
      }

      const finalEligibility = await evaluateObjectPublicationEligibility(
        input.kind,
        input.objectId.toLowerCase(),
        liveConfig,
        client,
      );
      if (
        !finalEligibility.eligible
        || finalEligibility.projectId !== pair.projectId
        || finalEligibility.sourceRevision !== pair.sourceRevision
      ) {
        await client.query('ROLLBACK');
        return { ok: false, refused: 'not_authorized' };
      }

      await client.query('COMMIT');
      return {
        ok: true,
        deploymentId: liveConfig.deploymentId,
        sourceId: liveConfig.sourceId,
        kind: input.kind,
        objectId: finalEligibility.objectId,
        projectId: finalEligibility.projectId,
        compartmentId: finalEligibility.compartmentId,
        sourceRevision: finalEligibility.sourceRevision,
        payloadDigest: finalEligibility.payloadDigest,
        authzGeneration: liveConfig.authzGeneration,
        projection: finalEligibility.projection,
      };
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return { ok: false, refused: 'not_authorized' };
    } finally {
      client.release();
    }
  }

  private async verifyCurrentReaderObjectAccess(
    req: AuthRequest,
    kind: BoardObjectKind,
    objectId: string,
    q: Queryable,
  ): Promise<boolean> {
    if (kind === 'task') {
      const checkRes = await q.query(
        `SELECT id::text AS id FROM tasks WHERE id = $1::uuid AND archived_at IS NULL AND status <> 'archived'`,
        [objectId],
      );
      if (checkRes.rows.length === 0) return false;
      const authorized = await filterAuthorizedResources(
        req,
        'read',
        [{ id: objectId }],
        (item) => ({ type: 'task', id: item.id }),
        q,
      );
      return authorized.length === 1;
    }

    if (kind === 'project') {
      const projRes = await q.query(
        `SELECT id::text AS id FROM projects WHERE id = $1::uuid AND status = 'active' AND NOT is_hidden`,
        [objectId],
      );
      if (projRes.rows.length === 0) return false;
      const authorized = await filterAuthorizedResources(
        req,
        'read',
        [{ id: objectId }],
        (item) => ({ type: 'project', id: item.id }),
        q,
      );
      return authorized.length === 1;
    }

    const rptRes = await q.query(
      `SELECT id::text AS id, auto_promoted, source_task_id::text AS source_task_id,
              source_outpost_visibility_tier, task_ids
         FROM reports
        WHERE id = $1::uuid AND deleted_at IS NULL AND status <> 'archived'`,
      [objectId],
    );
    if (rptRes.rows.length === 0) return false;
    const row = rptRes.rows[0] as Record<string, unknown>;
    const visible = await filterVisibleReports(req, [{
      id: String(row.id),
      auto_promoted: Boolean(row.auto_promoted),
      source_task_id: row.source_task_id ? String(row.source_task_id) : null,
      source_outpost_visibility_tier: row.source_outpost_visibility_tier ? String(row.source_outpost_visibility_tier) : null,
    }]);
    if (visible.length !== 1) return false;
    const narrowed = await narrowReportAnswer(req, {
      id: String(row.id),
      task_ids: Array.isArray(row.task_ids) ? (row.task_ids as string[]) : [],
    });
    void narrowed;
    return true;
  }

  /**
   * Distinct authorized item-level processing view (separate from shared estate channel).
   * Strictly requires administrator login session, single-deployment scope,
   * reader recheck, and suppresses private identifiers and cross-deployment rows.
   */
  async getProcessingItems(
    req: AuthRequest,
    input: { deploymentId: string; limit?: number },
  ): Promise<{
    deploymentId: string;
    items: Array<{
      kind: BoardObjectKind;
      objectId: string;
      projectId: string | null;
      decision: BoardDecisionKind;
      decisionSeq: number;
      outboxState: 'pending' | 'acked';
      sourceRevision: string;
      updatedAt: string;
    }>;
  }> {
    if (!isAdministratorLoginSession(req)) {
      throw new BoardPublicationError(403, 'ADMIN_SESSION_REQUIRED', 'Item-level Board processing requires an administrator login session');
    }
    if (!DEPLOYMENT_ID_RE.test(input.deploymentId)) {
      throw new BoardPublicationError(404, 'DEPLOYMENT_NOT_FOUND', 'Board publication deployment not found');
    }
    const config = await this.getDeployment(input.deploymentId);
    if (!config) {
      throw new BoardPublicationError(404, 'DEPLOYMENT_NOT_FOUND', 'Board publication deployment not found');
    }
    const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? 50)), BOARD_PUBLICATION_PAGE_MAX);
    const res = await this.db.query(
      `SELECT h.object_kind, h.object_id::text AS object_id, h.project_id::text AS project_id,
              h.last_decision, h.last_decision_seq, h.source_revision, h.updated_at,
              COALESCE(
                (SELECT l.outbox_state FROM board_publication_ledger l
                  WHERE l.deployment_id = h.deployment_id
                    AND l.object_kind = h.object_kind
                    AND l.object_id = h.object_id
                    AND l.decision_seq = h.last_decision_seq
                  LIMIT 1),
                'acked'
              ) AS outbox_state
         FROM board_publication_heads h
        WHERE h.deployment_id = $1
        ORDER BY h.updated_at DESC, h.object_id ASC
        LIMIT $2`,
      [config.deploymentId, limit],
    );

    const items: Array<{
      kind: BoardObjectKind;
      objectId: string;
      projectId: string | null;
      decision: BoardDecisionKind;
      decisionSeq: number;
      outboxState: 'pending' | 'acked';
      sourceRevision: string;
      updatedAt: string;
    }> = [];

    for (const row of res.rows as Array<Record<string, unknown>>) {
      const kind = row.object_kind as BoardObjectKind;
      const objectId = String(row.object_id).toLowerCase();
      const decision = row.last_decision as BoardDecisionKind;
      if (decision === 'publish') {
        const canRead = await this.verifyCurrentReaderObjectAccess(req, kind, objectId, this.db);
        if (!canRead) continue;
      }
      items.push({
        kind,
        objectId,
        projectId: decision === 'publish' && row.project_id ? String(row.project_id).toLowerCase() : null,
        decision,
        decisionSeq: Number(row.last_decision_seq),
        outboxState: (row.outbox_state as 'pending' | 'acked') ?? 'acked',
        sourceRevision: String(row.source_revision),
        updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
      });
    }

    return {
      deploymentId: config.deploymentId,
      items,
    };
  }

  /**
   * Configure or update a Board publication pilot deployment (strictly admin login
   * session + single-use step-up). Rejects mismatched compartment mappings.
   */
  async upsertDeployment(
    req: AuthRequest,
    input: {
      deploymentId: string;
      sourceId: string;
      connectorPrincipalId: string;
      brokerServiceId?: string | null;
      enabled: boolean;
      approvedProjectIds: string[];
      compartmentMap: Record<string, string>;
      capabilityTtlSeconds?: number;
      grantTtlSeconds?: number;
      stepUpToken?: string;
    },
  ): Promise<BoardPublicationDeploymentConfig> {
    if (!isAdministratorLoginSession(req)) {
      throw new BoardPublicationError(403, 'ADMIN_SESSION_REQUIRED', 'Configuring Board publication requires an administrator login session');
    }
    if (!DEPLOYMENT_ID_RE.test(input.deploymentId) || !UUID_RE.test(input.sourceId) || !UUID_RE.test(input.connectorPrincipalId)) {
      throw new BoardPublicationError(400, 'INVALID_DEPLOYMENT_INPUT', 'Invalid deploymentId, sourceId, or connectorPrincipalId');
    }
    if (input.brokerServiceId && !UUID_RE.test(input.brokerServiceId)) {
      throw new BoardPublicationError(400, 'INVALID_DEPLOYMENT_INPUT', 'Invalid brokerServiceId');
    }
    const approvedProjectIds = [...new Set(input.approvedProjectIds.map((p) => p.toLowerCase()))];
    for (const pid of approvedProjectIds) {
      if (!UUID_RE.test(pid)) {
        throw new BoardPublicationError(400, 'INVALID_PROJECT_ID', `Invalid project UUID: ${pid}`);
      }
      const comp = input.compartmentMap[pid] ?? input.compartmentMap[pid.toUpperCase()];
      if (!comp || comp.toLowerCase() !== pid) {
        throw new BoardPublicationError(400, 'COMPARTMENT_MISMATCH', `Compartment for project ${pid} must equal the project UUID`);
      }
    }
    const capabilityTtl = Math.trunc(input.capabilityTtlSeconds ?? BOARD_PUBLICATION_CAPABILITY_MAX_TTL_SECONDS);
    const grantTtl = Math.trunc(input.grantTtlSeconds ?? BOARD_BROKER_GRANT_MAX_TTL_SECONDS);
    if (capabilityTtl < 5 || capabilityTtl > BOARD_PUBLICATION_CAPABILITY_MAX_TTL_SECONDS) {
      throw new BoardPublicationError(400, 'INVALID_CAPABILITY_TTL', `capabilityTtlSeconds must be 5..${BOARD_PUBLICATION_CAPABILITY_MAX_TTL_SECONDS}`);
    }
    if (grantTtl < 1 || grantTtl > BOARD_BROKER_GRANT_MAX_TTL_SECONDS) {
      throw new BoardPublicationError(400, 'INVALID_GRANT_TTL', `grantTtlSeconds must be 1..${BOARD_BROKER_GRANT_MAX_TTL_SECONDS}`);
    }
    if (input.enabled && !boardPublicationSigningConfigured()) {
      throw new BoardPublicationError(409, 'SIGNING_UNCONFIGURED', 'Cannot activate Board publication without separate publication and broker signing keysets');
    }

    const token = input.stepUpToken || (typeof req.headers['x-step-up-token'] === 'string' ? req.headers['x-step-up-token'] : undefined);
    const actor = req.authorizationActor ?? actorFromRequest(req);
    if (!token) {
      throw await stepUpRequiredError(
        actor.principalId!,
        BOARD_PUBLICATION_CONFIGURE_STEP_UP,
        input.deploymentId,
        'Configuring Board publication requires a single-use step-up token',
        this.db,
      );
    }
    await stepUpService.consume(this.db, {
      token,
      principalId: actor.principalId!,
      action: BOARD_PUBLICATION_CONFIGURE_STEP_UP,
      targetId: input.deploymentId,
      authMethod: req.authMethod,
    });

    const normalizedCompartmentMap: Record<string, string> = {};
    for (const pid of approvedProjectIds) normalizedCompartmentMap[pid] = pid;

    const res = await this.db.query(
      `INSERT INTO board_publication_deployments (
         deployment_id, source_id, connector_principal_id, broker_service_id,
         enabled, policy_generation, authz_generation, approved_project_ids,
         compartment_map, capability_ttl_seconds, grant_ttl_seconds
       ) VALUES ($1, $2::uuid, $3::uuid, $4::uuid, $5, 1, 1, $6::uuid[], $7::jsonb, $8, $9)
       ON CONFLICT (deployment_id) DO UPDATE SET
         source_id = EXCLUDED.source_id,
         connector_principal_id = EXCLUDED.connector_principal_id,
         broker_service_id = EXCLUDED.broker_service_id,
         enabled = EXCLUDED.enabled,
         policy_generation = board_publication_deployments.policy_generation + 1,
         authz_generation = board_publication_deployments.authz_generation + 1,
         approved_project_ids = EXCLUDED.approved_project_ids,
         compartment_map = EXCLUDED.compartment_map,
         capability_ttl_seconds = EXCLUDED.capability_ttl_seconds,
         grant_ttl_seconds = EXCLUDED.grant_ttl_seconds,
         updated_at = NOW()
       RETURNING *`,
      [
        input.deploymentId,
        input.sourceId.toLowerCase(),
        input.connectorPrincipalId.toLowerCase(),
        input.brokerServiceId ? input.brokerServiceId.toLowerCase() : null,
        input.enabled,
        approvedProjectIds,
        JSON.stringify(normalizedCompartmentMap),
        capabilityTtl,
        grantTtl,
      ],
    );

    await auditService.record(
      {
        action: 'board_publication.configure',
        actor: auditActorFromRequest(req),
        resourceType: 'service',
        resourceId: input.sourceId.toLowerCase(),
        outcome: 'success',
        metadata: {
          deploymentId: input.deploymentId,
          enabled: input.enabled,
          approvedProjectCount: approvedProjectIds.length,
        },
      },
      this.db,
    );

    return mapDeploymentRow(res.rows[0] as Record<string, unknown>);
  }

  /**
   * Emergency / planned rollback: disables broker egress immediately, invalidates
   * outstanding grant nonces, and advances generations while keeping retained
   * rows fenced.
   */
  async rollbackDeployment(
    req: AuthRequest,
    input: { deploymentId: string; stepUpToken?: string },
  ): Promise<BoardPublicationDeploymentConfig> {
    if (!isAdministratorLoginSession(req)) {
      throw new BoardPublicationError(403, 'ADMIN_SESSION_REQUIRED', 'Rollback requires an administrator login session');
    }
    if (!DEPLOYMENT_ID_RE.test(input.deploymentId)) {
      throw new BoardPublicationError(404, 'DEPLOYMENT_NOT_FOUND', 'Board publication deployment not found');
    }
    const token = input.stepUpToken || (typeof req.headers['x-step-up-token'] === 'string' ? req.headers['x-step-up-token'] : undefined);
    const actor = req.authorizationActor ?? actorFromRequest(req);
    if (!token) {
      throw await stepUpRequiredError(
        actor.principalId!,
        BOARD_PUBLICATION_ROLLBACK_STEP_UP,
        input.deploymentId,
        'Rolling back Board publication requires a single-use step-up token',
        this.db,
      );
    }
    await stepUpService.consume(this.db, {
      token,
      principalId: actor.principalId!,
      action: BOARD_PUBLICATION_ROLLBACK_STEP_UP,
      targetId: input.deploymentId,
      authMethod: req.authMethod,
    });

    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const upd = await client.query(
        `UPDATE board_publication_deployments
            SET enabled = FALSE,
                policy_generation = policy_generation + 1,
                authz_generation = authz_generation + 1,
                updated_at = NOW()
          WHERE deployment_id = $1
          RETURNING *`,
        [input.deploymentId],
      );
      if (upd.rows.length === 0) {
        await client.query('ROLLBACK');
        throw new BoardPublicationError(404, 'DEPLOYMENT_NOT_FOUND', 'Board publication deployment not found');
      }
      await client.query(
        `UPDATE board_publication_nonces
            SET expires_at = NOW()
          WHERE deployment_id = $1 AND expires_at > NOW()`,
        [input.deploymentId],
      );
      await client.query('COMMIT');
      const cfg = mapDeploymentRow(upd.rows[0] as Record<string, unknown>);
      await auditService.record(
        {
          action: 'board_publication.rollback',
          actor: auditActorFromRequest(req),
          resourceType: 'service',
          resourceId: cfg.sourceId,
          outcome: 'success',
          metadata: { deploymentId: cfg.deploymentId },
        },
        this.db,
      );
      return cfg;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}

export const boardPublicationService = new BoardPublicationService();
