/**
 * CodeMapRelayService.ts — Core -> RelayBrain Guardian relay for CodeMap RM-4 (1902985a, Q1=A, Q3=A, Q5=A).
 *
 * All reads traverse mapReadable() concealment (404 REPOSITORY_NOT_FOUND) BEFORE any outbound dial (I-6).
 * Every outbound wire call uses POST JSON (/knowledge/codemap/*) with KnowledgeChannelAuth + dialTrustFor +
 * KnowledgeDialClient (256 KiB cap) and rh-knowledge-assertion+jwt when asserted.
 */
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { dialKnowledgeSource } from './KnowledgeDialClient';
import { dialTrustFor, type EndpointTrustRow } from './KnowledgeEndpointTrust';
import { evaluateKnowledgeArms, type KnowledgeSourceArmRow } from './KnowledgeArmEvaluator';
import { resolveChannelCredential, channelAuthDialOptions } from './KnowledgeChannelAuth';
import { signKnowledgeAssertion } from './KnowledgeAssertionSigner';
import { isRepositoryAdministrator, KnowledgeRepositoryError, knowledgeRepositoryService, type RepositoryActor } from './KnowledgeRepositoryService';
import { callerGroupIds } from '../routes/knowledge';
import { logCaughtWarning } from '../utils/secretSafeLog';

export const CODEMAP_TRUTH_BASIS = 'codemap_locator_only';
export const CODEMAP_LOCATOR_BANNER =
  'CodeMap is a structural locator, not source truth; read the exact source file/lines before citing behavior. ' +
  'Files with zero extracted symbols are absent from graph nodes.';
export const CODEMAP_MAX_RESPONSE_BYTES = 262_144; // 256 KiB (Q5=A)
export const CODEMAP_MAX_LIMIT = 25;

export type CodeMapAction = 'status' | 'search' | 'neighborhood' | 'path' | 'file';

interface CodeMapServiceRow extends KnowledgeSourceArmRow, EndpointTrustRow {
  knowledge_query_endpoint: string | null;
  knowledge_get_endpoint: string | null;
  knowledge_allowed_networks: string[] | null;
  knowledge_core_credential_ref: string | null;
}

// The knowledge fan-out's candidate join (KnowledgeCandidateAdmission, behind KnowledgeFanoutExecutor.loadCandidateRows): the Service row's own
// columns and its CURRENT descriptor version. The descriptor lives in service_descriptor_versions and the dial
// trust in the knowledge_endpoint_* columns; a retired Service is no CodeMap source. Callers append `AND ...`.
const SERVICE_SELECT = `
  SELECT s.id, s.slug, s.status, s.retired_at,
         s.knowledge_query_endpoint, s.knowledge_get_endpoint,
         s.knowledge_claims_mode, s.knowledge_subject_mode,
         s.knowledge_relevant_groups, s.knowledge_allowed_networks,
         s.knowledge_core_credential_ref, s.current_descriptor_version,
         s.knowledge_endpoint_trust, s.knowledge_endpoint_certificate_pem,
         s.knowledge_endpoint_certificate_sha256,
         v.descriptor
    FROM services s
    LEFT JOIN service_descriptor_versions v
      ON v.service_id = s.id AND v.version = s.current_descriptor_version
   WHERE s.retired_at IS NULL
     AND s.status <> 'retired'`;
const WITH_ENDPOINT = 'AND (s.knowledge_get_endpoint IS NOT NULL OR s.knowledge_query_endpoint IS NOT NULL)';

export function codemapEndpointUrl(endpoint: string, action: string): string | null {
  let url: URL;
  try { url = new URL(endpoint); } catch { return null; }
  const match = /^(.*)\/knowledge\/(get|search)\/?$/.exec(url.pathname);
  if (!match) return null;
  url.pathname = `${match[1]}/knowledge/codemap/${action}`;
  url.search = '';
  return url.toString();
}

export function serviceSupportsCodemap(row: Pick<CodeMapServiceRow, 'descriptor'> | null | undefined): boolean {
  const cats = row?.descriptor?.knowledgeSource?.categories;
  return Array.isArray(cats) && cats.includes('relaybrain:codemap');
}

function clampInt(raw: unknown, def: number, min: number, max: number): number {
  if (raw === undefined || raw === null || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function issuerFromRequest(req: AuthRequest): string {
  const configured = process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ISSUER?.trim();
  if (configured) return configured;
  const host = req.get('host') || 'localhost';
  const proto = req.protocol || 'https';
  return `${proto}://${host}/api`;
}

function buildDialOptions(row: CodeMapServiceRow, url: string, payload: Record<string, unknown>, timeoutMs: number, maxResponseBytes: number) {
  const cred = resolveChannelCredential(row.knowledge_core_credential_ref ?? null);
  const channel = cred ? channelAuthDialOptions(cred) : null;
  return {
    url,
    method: 'POST' as const,
    body: JSON.stringify(payload),
    headers: { 'content-type': 'application/json', ...(channel?.headers ?? {}) },
    allowedNetworks: row.knowledge_allowed_networks ?? [],
    ...(channel?.clientCertificate ? { clientCertificate: channel.clientCertificate } : {}),
    maxResponseBytes,
    timeoutMs,
    trust: dialTrustFor(row),
  };
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new KnowledgeRepositoryError(502, 'CODEMAP_UPSTREAM_ERROR', 'CodeMap upstream returned non-object JSON');
  }
  return parsed as Record<string, unknown>;
}

export class CodeMapRelayService {
  private async loadServiceRow(serviceId: string): Promise<CodeMapServiceRow | null> {
    const res = await pool.query(`${SERVICE_SELECT} AND s.id = $1`, [serviceId]);
    return (res.rows[0] as CodeMapServiceRow | undefined) ?? null;
  }

  async read(
    req: AuthRequest,
    actor: RepositoryActor,
    rawRepositoryId: unknown,
    action: CodeMapAction,
    query: Record<string, unknown>,
    pathParams: { nodeId?: string } = {},
  ): Promise<Record<string, unknown>> {
    // Step 1 (I-6): concealment first — 404 REPOSITORY_NOT_FOUND with ZERO outbound dials on refusal.
    const record = await knowledgeRepositoryService.mapReadable(pool, actor, rawRepositoryId);
    const serviceRow = await this.loadServiceRow(record.service_id);
    const baseEndpoint = serviceRow?.knowledge_get_endpoint || serviceRow?.knowledge_query_endpoint || null;
    if (!serviceRow || !baseEndpoint || !serviceSupportsCodemap(serviceRow)) {
      throw new KnowledgeRepositoryError(
        503,
        'CODEMAP_EXTENSION_NOT_ENABLED',
        "The CodeMap extension is not enabled for this repository's knowledge Service",
      );
    }

    const url = codemapEndpointUrl(baseEndpoint, action);
    if (!url) {
      throw new KnowledgeRepositoryError(
        503,
        'CODEMAP_EXTENSION_NOT_ENABLED',
        "The CodeMap extension is not enabled for this repository's knowledge Service",
      );
    }

    const payload: Record<string, unknown> = {
      protocol_version: 2,
      repository_id: record.id,
    };

    if (action === 'search') {
      const q = typeof query.q === 'string' ? query.q.trim() : '';
      if (!q || q.length > 256) {
        throw new KnowledgeRepositoryError(400, 'INVALID_QUERY', 'q must be 1..256 characters');
      }
      payload.q = q;
      if (typeof query.branch === 'string' && query.branch.trim()) payload.branch = query.branch.trim();
      if (typeof query.kind === 'string' && query.kind.trim()) payload.kind = query.kind.trim();
      if (typeof query.cursor === 'string' && query.cursor.trim()) payload.cursor = query.cursor.trim();
      payload.limit = clampInt(query.limit, CODEMAP_MAX_LIMIT, 1, CODEMAP_MAX_LIMIT);
    } else if (action === 'neighborhood') {
      const nodeId = typeof pathParams.nodeId === 'string' ? pathParams.nodeId.trim() : '';
      if (!nodeId) throw new KnowledgeRepositoryError(400, 'INVALID_NODE_ID', 'nodeId is required');
      payload.nodeId = nodeId;
      if (typeof query.branch === 'string' && query.branch.trim()) payload.branch = query.branch.trim();
      payload.hops = clampInt(query.hops, 1, 1, 2);
      if (typeof query.cursor === 'string' && query.cursor.trim()) payload.cursor = query.cursor.trim();
      payload.limit = clampInt(query.limit, CODEMAP_MAX_LIMIT, 1, CODEMAP_MAX_LIMIT);
    } else if (action === 'path') {
      const src = typeof query.src === 'string' ? query.src.trim() : '';
      const dst = typeof query.dst === 'string' ? query.dst.trim() : '';
      if (!src || !dst) throw new KnowledgeRepositoryError(400, 'INVALID_PATH_ARGS', 'src and dst are required');
      payload.src = src;
      payload.dst = dst;
      if (typeof query.branch === 'string' && query.branch.trim()) payload.branch = query.branch.trim();
      payload.maxHops = clampInt(query.maxHops, 6, 1, 12);
    } else if (action === 'file') {
      const filePath = typeof query.path === 'string' ? query.path.trim() : '';
      if (!filePath) throw new KnowledgeRepositoryError(400, 'INVALID_FILE_PATH', 'path is required');
      payload.path = filePath;
      if (typeof query.branch === 'string' && query.branch.trim()) payload.branch = query.branch.trim();
      if (typeof query.cursor === 'string' && query.cursor.trim()) payload.cursor = query.cursor.trim();
      payload.limit = clampInt(query.limit, CODEMAP_MAX_LIMIT, 1, CODEMAP_MAX_LIMIT);
    }

    const isAdmin = actor.loginSession && actor.administratorSession && isRepositoryAdministrator(actor);
    if (serviceRow.knowledge_claims_mode === 'asserted') {
      const arms = await evaluateKnowledgeArms(req, serviceRow);
      if (!arms) {
        throw new KnowledgeRepositoryError(403, 'CODEMAP_NOT_AUTHORIZED', 'Caller is not authorized to dial this knowledge Service');
      }
      const groupIds = await callerGroupIds(req);
      payload.assertion = await signKnowledgeAssertion({
        armEvaluation: arms,
        issuer: issuerFromRequest(req),
        callerGroupIds: groupIds,
        adm: isAdmin,
      });
    }

    const dialed = await dialKnowledgeSource(buildDialOptions(serviceRow, url, payload, 9000, CODEMAP_MAX_RESPONSE_BYTES));
    if (!dialed.ok) {
      throw new KnowledgeRepositoryError(
        dialed.failure === 'timedOut' ? 504 : 502,
        'CODEMAP_UPSTREAM_ERROR',
        'Failed to query CodeMap service',
      );
    }
    if (dialed.status === 404 || dialed.status === 503) {
      throw new KnowledgeRepositoryError(
        503,
        'CODEMAP_EXTENSION_NOT_ENABLED',
        "The CodeMap extension is not enabled for this repository's knowledge Service",
      );
    }
    if (dialed.status >= 400) {
      throw new KnowledgeRepositoryError(dialed.status, 'CODEMAP_UPSTREAM_ERROR', 'Failed to query CodeMap service');
    }

    const answer = parseJsonObject(dialed.body);
    answer.truth_basis = CODEMAP_TRUTH_BASIS;
    answer.locator_banner = CODEMAP_LOCATOR_BANNER;

    if (!isAdmin) {
      delete answer.prescan_redacted_count;
      delete answer.last_error_code;
      delete answer.last_error_redacted;
    }

    if (action === 'status') {
      await this.persistSyncState(record.id, answer).catch(() => {});
    }

    return answer;
  }

  async discover(
    serviceId: string | null | undefined,
    body: {
      credentialName: string;
      orgName: string;
      providerType: string;
      forgeHost: Record<string, unknown>;
    },
  ): Promise<Record<string, unknown>> {
    let serviceRow: CodeMapServiceRow | null = null;
    if (serviceId) {
      serviceRow = await this.loadServiceRow(serviceId);
    } else {
      const res = await pool.query(`${SERVICE_SELECT} ${WITH_ENDPOINT}`);
      serviceRow = (res.rows as CodeMapServiceRow[]).find((r) => serviceSupportsCodemap(r)) ?? null;
    }
    const baseEndpoint = serviceRow?.knowledge_get_endpoint || serviceRow?.knowledge_query_endpoint || null;
    if (!serviceRow || !baseEndpoint || !serviceSupportsCodemap(serviceRow)) {
      throw new KnowledgeRepositoryError(
        503,
        'CODEMAP_EXTENSION_NOT_ENABLED',
        'The CodeMap extension is not enabled for this knowledge Service',
      );
    }
    const url = codemapEndpointUrl(baseEndpoint, 'discover');
    if (!url) {
      throw new KnowledgeRepositoryError(
        503,
        'CODEMAP_EXTENSION_NOT_ENABLED',
        'The CodeMap extension is not enabled for this knowledge Service',
      );
    }
    const payload = { protocol_version: 2, ...body };
    const dialed = await dialKnowledgeSource(buildDialOptions(serviceRow, url, payload, 15000, CODEMAP_MAX_RESPONSE_BYTES));
    if (!dialed.ok) {
      throw new KnowledgeRepositoryError(502, 'FORGE_DISCOVER_FAILED', 'Failed to discover org repositories');
    }
    if (dialed.status === 404 || dialed.status === 503) {
      throw new KnowledgeRepositoryError(
        503,
        'CODEMAP_EXTENSION_NOT_ENABLED',
        'The CodeMap extension is not enabled for this knowledge Service',
      );
    }
    if (dialed.status >= 400) {
      throw new KnowledgeRepositoryError(502, 'FORGE_DISCOVER_FAILED', 'Failed to discover org repositories');
    }
    return parseJsonObject(dialed.body);
  }

  /** Best effort and never rejects: "Rebuild now" fires it after its own commit and does not await it. */
  async triggerRebuild(serviceId: string, repositoryId: string): Promise<void> {
    try {
      await this.triggerRebuildOnce(serviceId, repositoryId);
    } catch (err) {
      // The rebuild is already recorded as pending; emit a secret-safe warning without blocking the caller.
      logCaughtWarning('[CodeMap] triggerRebuild hint failed:', err);
    }
  }

  private async triggerRebuildOnce(serviceId: string, repositoryId: string): Promise<void> {
    const serviceRow = await this.loadServiceRow(serviceId);
    const baseEndpoint = serviceRow?.knowledge_get_endpoint || serviceRow?.knowledge_query_endpoint || null;
    if (!serviceRow || !baseEndpoint || !serviceSupportsCodemap(serviceRow)) return;
    const url = codemapEndpointUrl(baseEndpoint, 'rebuild');
    if (!url) return;
    const payload = { protocol_version: 2, repository_id: repositoryId };
    const dialed = await dialKnowledgeSource(buildDialOptions(serviceRow, url, payload, 5000, 65536));
    if (!dialed.ok) {
      logCaughtWarning(
        '[CodeMap] triggerRebuild dial failed:',
        new KnowledgeRepositoryError(dialed.failure === 'timedOut' ? 504 : 502, 'CODEMAP_UPSTREAM_ERROR', 'Rebuild hint dial failed'),
      );
    } else if (dialed.status >= 400) {
      logCaughtWarning(
        '[CodeMap] triggerRebuild upstream returned error:',
        new KnowledgeRepositoryError(dialed.status, 'CODEMAP_UPSTREAM_ERROR', 'Rebuild hint rejected'),
      );
    }
  }

  async syncCodeMapStates(): Promise<number> {
    const res = await pool.query(`${SERVICE_SELECT} ${WITH_ENDPOINT}`);
    let updated = 0;
    for (const row of res.rows as CodeMapServiceRow[]) {
      if (!serviceSupportsCodemap(row)) continue;
      const baseEndpoint = row.knowledge_get_endpoint || row.knowledge_query_endpoint;
      if (!baseEndpoint) continue;
      const url = codemapEndpointUrl(baseEndpoint, 'sync-summary');
      if (!url) continue;
      const payload = { protocol_version: 2 };
      const dialed = await dialKnowledgeSource(buildDialOptions(row, url, payload, 9000, CODEMAP_MAX_RESPONSE_BYTES)).catch(() => null);
      if (!dialed?.ok || dialed.status >= 400) continue;
      let parsed: Record<string, unknown>;
      try { parsed = parseJsonObject(dialed.body); } catch { continue; }
      if (!Array.isArray(parsed.repositories)) continue;
      for (const item of parsed.repositories as Array<Record<string, unknown>>) {
        if (typeof item.repository_id === 'string') {
          await this.persistSyncState(item.repository_id, item).catch(() => {});
          updated += 1;
        }
      }
    }
    return updated;
  }

  private async persistSyncState(repositoryId: string, data: Record<string, unknown>): Promise<void> {
    const syncState = typeof data.sync_state === 'string' ? data.sync_state : 'pending';
    const defaultBranch = typeof data.default_branch_resolved === 'string' ? data.default_branch_resolved : null;
    const lastSyncAt = typeof data.last_rebuild_at === 'string'
      ? data.last_rebuild_at
      : (typeof data.last_sync_at === 'string' ? data.last_sync_at : null);
    const lastErrorCode = typeof data.last_error_code === 'string' ? data.last_error_code : null;
    const lastErrorRedacted = typeof data.last_error_redacted === 'string' ? data.last_error_redacted : null;
    const branchTruncation = typeof data.branch_truncation_reason === 'string' ? data.branch_truncation_reason : null;
    await pool.query(
      `INSERT INTO knowledge_repository_sync_state
         (repository_id, sync_state, default_branch_resolved, last_sync_at, last_error_code, last_error_redacted, branch_truncation_reason, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now())
       ON CONFLICT (repository_id) DO UPDATE SET
         sync_state = EXCLUDED.sync_state,
         default_branch_resolved = COALESCE(EXCLUDED.default_branch_resolved, knowledge_repository_sync_state.default_branch_resolved),
         last_sync_at = COALESCE(EXCLUDED.last_sync_at, knowledge_repository_sync_state.last_sync_at),
         last_error_code = EXCLUDED.last_error_code,
         last_error_redacted = EXCLUDED.last_error_redacted,
         branch_truncation_reason = EXCLUDED.branch_truncation_reason,
         updated_at = now()`,
      [repositoryId, syncState, defaultBranch, lastSyncAt, lastErrorCode, lastErrorRedacted, branchTruncation],
    );
  }
}

export const codeMapRelayService = new CodeMapRelayService();
