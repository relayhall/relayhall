/**
 * SessionChannelLinkService — verified prospective cross-channel session links
 * (`session_cross_channel_links`, migration 245; Task 89ce8441).
 *
 * Connects verified Board activity (`mcp`) to native model/token usage
 * (`codex`, `claude-code`, etc.) ONLY when backed by an explicit, authenticated
 * prospective binding (`mcp_bootstrap_attestation`, `envelope_pair_attestation`,
 * or `operator_verified`) under the SAME Account, active Organization root, and
 * Connector. Never infers links from timestamp overlap, display name, model, or
 * user alone, never fabricates historical links, and never multiplies tokens
 * across linked tasks or peer sessions.
 */
import crypto from 'node:crypto';
import { pool as defaultPool, telemetryReadPool } from '../db/connection';
import type { Request } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { filterAuthorizedResources } from '../middleware/sharedAuthorization';
import { scopesSatisfy } from '../utils/scopeMap';
import { activeConnectorAccountSql } from './ConnectorAccountScope';
import { renderTelemetryScopeSql, type TelemetryReadScope } from './TelemetryReadScope';
import {
  deriveSessionState,
  telemetryProjectionService,
  telemetrySessionKeyString,
  type TelemetryCostRow,
  type TelemetryLinkedSessionSummary,
  type TelemetrySessionKey,
  type TelemetrySessionState,
} from './TelemetryProjectionService';
import {
  SESSION_TASK_LINK_PRODUCT_RE,
  sessionTaskLinkService,
  type SessionTaskLinkDetail,
} from './SessionTaskLinkService';
import { type TelemetryPrincipalBinding, type TelemetryReasoningEffort } from '../types/TelemetryEnvelope';
import {
  isTelemetryPseudonym,
  loadTelemetryPepperSet,
  telemetryPepperConfigured,
  telemetrySessionReference,
} from '../utils/telemetryPepper';
import { CANONICAL_TASK_ID_RE } from '../utils/telemetryEnvelopeValidator';

export const SESSION_CHANNEL_BINDING_SOURCES = [
  'mcp_bootstrap_attestation',
  'envelope_pair_attestation',
  'operator_verified',
] as const;
export type SessionChannelBindingSource = (typeof SESSION_CHANNEL_BINDING_SOURCES)[number];

/** Maximum clock skew permitted when proving a native session occurred inside/after a bootstrap window. */
export const PROSPECTIVE_BINDING_SKEW_MS = 60_000;
const BOOTSTRAP_TOKEN_DOMAIN = 'rh.telemetry.binding.bootstrap/1';
const BOOTSTRAP_TOKEN_RE = /^rhlb_([A-Za-z0-9_-]{1,32})\.(\d+)\.(\d+)\.([0-9a-f]{64})$/;

interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
}

export interface CanonicalSessionPair {
  primaryProduct: string;
  primarySessionRef: string;
  pairedProduct: string;
  pairedSessionRef: string;
}

export interface BootstrapBindingAttestationPayload {
  accountId: string;
  organizationId: string;
  connectorId: string;
  mcpSessionRef: string;
  bootstrappedAtMs: number;
  expiresAtMs: number;
}

export interface TelemetryConnectedSession {
  linkId: string;
  connectorId: string;
  sourceProduct: string;
  sessionRef: string;
  bindingSource: SessionChannelBindingSource;
  firstLinkedAt: string;
  lastLinkedAt: string;
  state: TelemetrySessionState | null;
  models: string[];
  efforts: TelemetryReasoningEffort[];
  totalTokens: number | null;
  allTokens: number | null;
  allTokensUnknownConvention: number | null;
  linkedTasks: string[];
  linkDetails: SessionTaskLinkDetail[];
  /** Count of readable/account tasks spanned by this session pair (>1 triggers non-attribution warning). */
  sharedTaskCount: number;
}

export interface TaskConnectedNativePeer {
  linkId: string;
  connectorId: string;
  sourceProduct: string;
  sessionRef: string;
  bindingSource: SessionChannelBindingSource;
  state: TelemetrySessionState;
  models: string[];
  efforts: TelemetryReasoningEffort[];
  allTokens: number;
  allTokensUnknownConvention: number;
  cost: TelemetryCostRow[];
  /** Number of tasks associated with the Board/native session pair; >1 means full tokens are shared across tasks. */
  sharedTaskCount: number;
}

/** Deterministic ordering of two distinct (product, sessionRef) endpoints so (A,B) and (B,A) share one row. */
export function canonicalSessionPair(
  a: { sourceProduct: string; sessionRef: string },
  b: { sourceProduct: string; sessionRef: string },
): CanonicalSessionPair | null {
  if (!SESSION_TASK_LINK_PRODUCT_RE.test(a.sourceProduct) || !SESSION_TASK_LINK_PRODUCT_RE.test(b.sourceProduct)) {
    return null;
  }
  if (!isTelemetryPseudonym(a.sessionRef) || !isTelemetryPseudonym(b.sessionRef)) {
    return null;
  }
  if (a.sourceProduct === b.sourceProduct) {
    return null;
  }
  const cmp = a.sourceProduct < b.sourceProduct
    ? -1
    : a.sourceProduct > b.sourceProduct
      ? 1
      : (a.sessionRef < b.sessionRef ? -1 : a.sessionRef > b.sessionRef ? 1 : 0);
  if (cmp < 0) {
    return {
      primaryProduct: a.sourceProduct,
      primarySessionRef: a.sessionRef,
      pairedProduct: b.sourceProduct,
      pairedSessionRef: b.sessionRef,
    };
  }
  return {
    primaryProduct: b.sourceProduct,
    primarySessionRef: b.sessionRef,
    pairedProduct: a.sourceProduct,
    pairedSessionRef: a.sessionRef,
  };
}

function bindingHmac(pepper: Buffer, payload: BootstrapBindingAttestationPayload): string {
  const canonical = [
    BOOTSTRAP_TOKEN_DOMAIN,
    payload.accountId.toLowerCase(),
    payload.organizationId.toLowerCase(),
    payload.connectorId.toLowerCase(),
    payload.mcpSessionRef,
    String(payload.bootstrappedAtMs),
    String(payload.expiresAtMs),
  ].join('|');
  return crypto.createHmac('sha256', pepper).update(canonical, 'utf8').digest('hex');
}

/** Sign an opaque, non-secret prospective attestation token for a live MCP bootstrap session. */
export function signBootstrapBindingToken(payload: BootstrapBindingAttestationPayload): string | null {
  if (!telemetryPepperConfigured()) return null;
  if (!CANONICAL_TASK_ID_RE.test(payload.accountId)
    || !CANONICAL_TASK_ID_RE.test(payload.organizationId)
    || !CANONICAL_TASK_ID_RE.test(payload.connectorId)
    || !isTelemetryPseudonym(payload.mcpSessionRef)) {
    return null;
  }
  const set = loadTelemetryPepperSet();
  const pepper = set.peppers.get(set.activePepperId);
  if (!pepper) return null;
  const sig = bindingHmac(pepper, payload);
  return `rhlb_${set.activePepperId}.${Math.floor(payload.bootstrappedAtMs)}.${Math.floor(payload.expiresAtMs)}.${sig}`;
}

/** Verify a prospective bootstrap binding token against exact Account, Organization, Connector, and MCP sessionRef. */
export function verifyBootstrapBindingToken(
  token: string,
  expected: Pick<BootstrapBindingAttestationPayload, 'accountId' | 'organizationId' | 'connectorId' | 'mcpSessionRef'>,
  nowMs: number = Date.now(),
): { ok: true; bootstrappedAtMs: number; expiresAtMs: number; attestationHash: string } | { ok: false; code: string } {
  if (!telemetryPepperConfigured()) return { ok: false, code: 'TELEMETRY_PEPPER_MISSING' };
  const match = BOOTSTRAP_TOKEN_RE.exec(token);
  if (!match) return { ok: false, code: 'INVALID_BINDING_TOKEN' };
  const [, pepperId, bootRaw, expRaw, sigHex] = match;
  const bootstrappedAtMs = Number(bootRaw);
  const expiresAtMs = Number(expRaw);
  if (!Number.isFinite(bootstrappedAtMs) || !Number.isFinite(expiresAtMs) || expiresAtMs <= bootstrappedAtMs) {
    return { ok: false, code: 'INVALID_BINDING_TOKEN' };
  }
  if (nowMs > expiresAtMs) {
    return { ok: false, code: 'BINDING_TOKEN_EXPIRED' };
  }
  const set = loadTelemetryPepperSet();
  const pepper = set.peppers.get(pepperId);
  if (!pepper) return { ok: false, code: 'INVALID_BINDING_TOKEN' };
  const computed = bindingHmac(pepper, { ...expected, bootstrappedAtMs, expiresAtMs });
  const a = Buffer.from(computed, 'hex');
  const b = Buffer.from(sigHex, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, code: 'BINDING_ATTESTATION_MISMATCH' };
  }
  return {
    ok: true,
    bootstrappedAtMs,
    expiresAtMs,
    attestationHash: crypto.createHash('sha256').update(token, 'utf8').digest('hex'),
  };
}

function iso(value: unknown): string {
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

export type BindProspectiveResult =
  | {
      ok: true;
      linkId: string;
      created: boolean;
      primaryProduct: string;
      primarySessionRef: string;
      pairedProduct: string;
      pairedSessionRef: string;
      bindingSource: SessionChannelBindingSource;
      firstLinkedAt: string;
      lastLinkedAt: string;
    }
  | { ok: false; status: number; code: string; error: string };

export class SessionChannelLinkService {
  constructor(
    private readonly pool: Queryable = defaultPool as unknown as Queryable,
    private readonly readPool: Queryable = pool === (defaultPool as unknown as Queryable)
      ? ((telemetryReadPool ?? defaultPool) as unknown as Queryable)
      : pool,
  ) {}

  /** Resolve the active Organization/Account root principal for an Account & Connector pair. */
  async resolveActiveOrganizationAnchor(accountId: string, connectorId: string): Promise<string | null> {
    if (!CANONICAL_TASK_ID_RE.test(accountId) || !CANONICAL_TASK_ID_RE.test(connectorId)) return null;
    const result = await this.readPool.query(
      `WITH RECURSIVE chain AS (
         SELECT p.id, p.parent_principal_id, 0 AS depth
           FROM principals p
          WHERE p.id = $1 AND p.status = 'active'
         UNION ALL
         SELECT p.id, p.parent_principal_id, c.depth + 1
           FROM chain c
           JOIN principals p ON p.id = c.parent_principal_id
          WHERE c.depth < 16 AND p.status = 'active'
       )
       SELECT id::text AS root_id
         FROM chain
        WHERE id = $2 AND parent_principal_id IS NULL
        LIMIT 1`,
      [connectorId, accountId],
    );
    const row = result.rows[0];
    return row ? String(row.root_id) : null;
  }

  /**
   * Persist an explicit, authenticated prospective binding between an active MCP
   * session (`source_product = 'mcp'`) and a native runtime session under the
   * exact same Account, Organization root, and Connector.
   */
  async bindProspectiveMcpNative(input: {
    binding: TelemetryPrincipalBinding;
    claimedOrganizationId?: string | null;
    mcpSessionRef: string;
    bindingToken: string;
    nativeProduct: string;
    nativeSessionRef?: string | null;
    nativeSessionId?: string | null;
    now?: Date;
  }): Promise<BindProspectiveResult> {
    const now = input.now ?? new Date();
    const { accountId, connectorId, agentId } = input.binding;
    if (!SESSION_TASK_LINK_PRODUCT_RE.test(input.nativeProduct) || input.nativeProduct === 'mcp') {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_NATIVE_PRODUCT',
        error: 'nativeProduct must be a valid non-mcp ingest product identifier.',
      };
    }

    const derivedNativeRef = input.nativeSessionRef
      ? (isTelemetryPseudonym(input.nativeSessionRef) ? input.nativeSessionRef : null)
      : (typeof input.nativeSessionId === 'string' && input.nativeSessionId.length > 0
        ? telemetrySessionReference(input.nativeProduct, { session_id: input.nativeSessionId })
        : null);
    if (!derivedNativeRef || !isTelemetryPseudonym(input.mcpSessionRef)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_SESSION_REF',
        error: 'Both mcpSessionRef and a valid nativeSessionRef (or nativeSessionId) are required.',
      };
    }

    const orgAnchor = await this.resolveActiveOrganizationAnchor(accountId, connectorId);
    if (!orgAnchor) {
      return {
        ok: false,
        status: 403,
        code: 'CONNECTOR_ACCOUNT_INACTIVE',
        error: 'Connector is not actively delegated under this Account.',
      };
    }
    if (input.claimedOrganizationId && input.claimedOrganizationId.toLowerCase() !== orgAnchor.toLowerCase()) {
      return {
        ok: false,
        status: 403,
        code: 'ORGANIZATION_MISMATCH',
        error: 'Claimed organization does not match the authenticated Connector account root.',
      };
    }

    const tokenCheck = verifyBootstrapBindingToken(
      input.bindingToken,
      {
        accountId,
        organizationId: orgAnchor,
        connectorId,
        mcpSessionRef: input.mcpSessionRef,
      },
      now.getTime(),
    );
    if (!tokenCheck.ok) {
      return {
        ok: false,
        status: 403,
        code: tokenCheck.code,
        error: 'Binding attestation token is invalid, expired, or belongs to a different account, organization, connector, or session.',
      };
    }

    // Verify exact session existence under this (account_id, connector_id) and enforce
    // the prospective timing rule: the native session cannot have ended completely before
    // this bootstrap window began (prevents retroactive historical link fabrication).
    const sessionCheck = await this.readPool.query(
      `SELECT e.source_product, e.session_ref,
              MIN(e.observed_at) AS first_observed_at,
              MAX(e.observed_at) AS last_observed_at
         FROM session_events e
        WHERE e.account_id = $1
          AND e.connector_id = $2
          AND ((e.source_product = 'mcp' AND e.session_ref = $3)
            OR (e.source_product = $4 AND e.session_ref = $5))
        GROUP BY e.source_product, e.session_ref`,
      [accountId, connectorId, input.mcpSessionRef, input.nativeProduct, derivedNativeRef],
    );
    const nativeRow = sessionCheck.rows.find(
      (r) => String(r.source_product) === input.nativeProduct && String(r.session_ref) === derivedNativeRef,
    );
    const mcpRow = sessionCheck.rows.find(
      (r) => String(r.source_product) === 'mcp' && String(r.session_ref) === input.mcpSessionRef,
    );
    if (!nativeRow || !mcpRow) {
      return {
        ok: false,
        status: 404,
        code: 'SESSION_NOT_FOUND',
        error: 'Both the Board MCP session and the native runtime session must exist under this Account and Connector.',
      };
    }

    const nativeLastMs = new Date(String(nativeRow.last_observed_at)).getTime();
    if (nativeLastMs + PROSPECTIVE_BINDING_SKEW_MS < tokenCheck.bootstrappedAtMs) {
      return {
        ok: false,
        status: 409,
        code: 'HISTORICAL_BINDING_FORBIDDEN',
        error: 'Cannot bind historical native sessions that ended before this prospective bootstrap window.',
      };
    }

    const pair = canonicalSessionPair(
      { sourceProduct: 'mcp', sessionRef: input.mcpSessionRef },
      { sourceProduct: input.nativeProduct, sessionRef: derivedNativeRef },
    );
    if (!pair) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_SESSION_PAIR',
        error: 'Session pair must name two distinct valid channels.',
      };
    }

    const existing = await this.readPool.query(
      `SELECT id, revoked_at
         FROM session_cross_channel_links
        WHERE account_id = $1 AND connector_id = $2
          AND primary_product = $3 AND primary_session_ref = $4
          AND paired_product = $5 AND paired_session_ref = $6
        LIMIT 1`,
      [
        accountId, connectorId,
        pair.primaryProduct, pair.primarySessionRef,
        pair.pairedProduct, pair.pairedSessionRef,
      ],
    );
    if (existing.rows[0]?.revoked_at) {
      return {
        ok: false,
        status: 409,
        code: 'LINK_REVOKED',
        error: 'This cross-channel session link was revoked and cannot be re-activated by replay.',
      };
    }

    const inserted = await this.pool.query(
      `INSERT INTO session_cross_channel_links (
         account_id, organization_id, connector_id, agent_id,
         primary_product, primary_session_ref, paired_product, paired_session_ref,
         binding_source, attestation_hash, first_linked_at, last_linked_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'mcp_bootstrap_attestation', $9, $10, $10)
       ON CONFLICT ON CONSTRAINT sccl_unique DO UPDATE SET
         last_linked_at = GREATEST(session_cross_channel_links.last_linked_at, EXCLUDED.last_linked_at),
         agent_id = COALESCE(session_cross_channel_links.agent_id, EXCLUDED.agent_id)
       RETURNING id, first_linked_at, last_linked_at, (xmax = 0) AS created`,
      [
        accountId, orgAnchor, connectorId, agentId,
        pair.primaryProduct, pair.primarySessionRef,
        pair.pairedProduct, pair.pairedSessionRef,
        tokenCheck.attestationHash, now.toISOString(),
      ],
    );
    const out = inserted.rows[0];
    return {
      ok: true,
      linkId: String(out.id),
      created: out.created === true,
      primaryProduct: pair.primaryProduct,
      primarySessionRef: pair.primarySessionRef,
      pairedProduct: pair.pairedProduct,
      pairedSessionRef: pair.pairedSessionRef,
      bindingSource: 'mcp_bootstrap_attestation',
      firstLinkedAt: iso(out.first_linked_at),
      lastLinkedAt: iso(out.last_linked_at),
    };
  }

  /** Revoke a verified link inside the caller's telemetry scope. Foreign/missing links answer identically (null). */
  async revokeLink(viewerScope: TelemetryReadScope, actorPrincipalId: string | null, linkId: string): Promise<boolean> {
    if (!/^\d+$/.test(linkId)) return false;
    const params: unknown[] = [linkId, actorPrincipalId];
    const narrowing = renderTelemetryScopeSql(viewerScope, 'l.account_id', params.length + 1);
    params.push(...narrowing.params);
    const updated = await this.pool.query(
      `UPDATE session_cross_channel_links l
          SET revoked_at = COALESCE(l.revoked_at, now()),
              revoked_by = COALESCE(l.revoked_by, $2)
        WHERE l.id = $1::bigint
          AND l.revoked_at IS NULL
          AND ${narrowing.sql}
        RETURNING l.id`,
      params,
    );
    return (updated.rowCount ?? updated.rows.length) > 0;
  }

  private async queryActiveLinksForKeys(
    viewerScope: TelemetryReadScope,
    keys: readonly TelemetrySessionKey[],
  ): Promise<Record<string, unknown>[]> {
    if (keys.length === 0) return [];
    const params: unknown[] = [
      keys.map((k) => k.connectorId),
      keys.map((k) => k.sourceProduct),
      keys.map((k) => k.sessionRef),
    ];
    const narrowing = renderTelemetryScopeSql(viewerScope, 'l.account_id', params.length + 1);
    params.push(...narrowing.params);
    const result = await this.readPool.query(
      `SELECT l.id, l.account_id, l.organization_id, l.connector_id,
              l.primary_product, l.primary_session_ref,
              l.paired_product, l.paired_session_ref,
              l.binding_source, l.first_linked_at, l.last_linked_at
         FROM session_cross_channel_links l
        WHERE ${narrowing.sql}
          AND l.revoked_at IS NULL
          AND ${activeConnectorAccountSql('l.connector_id', 'l.account_id')}
          AND (l.organization_id IS NULL OR EXISTS (
                SELECT 1 FROM principals oa WHERE oa.id = l.organization_id AND oa.status = 'active'
              ))
          AND (
            (l.connector_id, l.primary_product, l.primary_session_ref) IN (
              SELECT k.connector_id, k.source_product, k.session_ref
                FROM unnest($1::uuid[], $2::text[], $3::text[]) AS k(connector_id, source_product, session_ref)
            )
            OR (l.connector_id, l.paired_product, l.paired_session_ref) IN (
              SELECT k.connector_id, k.source_product, k.session_ref
                FROM unnest($1::uuid[], $2::text[], $3::text[]) AS k(connector_id, source_product, session_ref)
            )
          )
        ORDER BY l.last_linked_at DESC, l.id DESC`,
      params,
    );
    return result.rows;
  }

  /**
   * Read verified non-revoked cross-channel peer links for `keys`, enforcing
   * current Account narrowing, active Organization anchor, active Connector
   * delegation, and live Task visibility (zero hidden Task leaks).
   */
  async connectedSessionsFor(
    viewerScope: TelemetryReadScope,
    keys: readonly TelemetrySessionKey[],
    req?: Request,
    now: Date = new Date(),
  ): Promise<Map<string, TelemetryConnectedSession[]>> {
    const out = new Map<string, TelemetryConnectedSession[]>();
    const rows = await this.queryActiveLinksForKeys(viewerScope, keys);
    if (rows.length === 0) return out;

    const requestedSet = new Map<string, TelemetrySessionKey>();
    for (const k of keys) requestedSet.set(telemetrySessionKeyString(k), k);

    const pairs: Array<{
      selfKey: string;
      peerKeyObj: TelemetrySessionKey;
      linkId: string;
      bindingSource: SessionChannelBindingSource;
      firstLinkedAt: string;
      lastLinkedAt: string;
    }> = [];
    const uniquePeers = new Map<string, TelemetrySessionKey>();

    for (const row of rows) {
      const connectorId = String(row.connector_id);
      const primaryKey: TelemetrySessionKey = {
        connectorId,
        sourceProduct: String(row.primary_product),
        sessionRef: String(row.primary_session_ref),
      };
      const pairedKey: TelemetrySessionKey = {
        connectorId,
        sourceProduct: String(row.paired_product),
        sessionRef: String(row.paired_session_ref),
      };
      const primaryStr = telemetrySessionKeyString(primaryKey);
      const pairedStr = telemetrySessionKeyString(pairedKey);
      const bSource = (SESSION_CHANNEL_BINDING_SOURCES as readonly string[]).includes(String(row.binding_source))
        ? String(row.binding_source) as SessionChannelBindingSource
        : 'mcp_bootstrap_attestation';

      if (requestedSet.has(primaryStr)) {
        pairs.push({
          selfKey: primaryStr,
          peerKeyObj: pairedKey,
          linkId: String(row.id),
          bindingSource: bSource,
          firstLinkedAt: iso(row.first_linked_at),
          lastLinkedAt: iso(row.last_linked_at),
        });
        uniquePeers.set(pairedStr, pairedKey);
      }
      if (requestedSet.has(pairedStr)) {
        pairs.push({
          selfKey: pairedStr,
          peerKeyObj: primaryKey,
          linkId: String(row.id),
          bindingSource: bSource,
          firstLinkedAt: iso(row.first_linked_at),
          lastLinkedAt: iso(row.last_linked_at),
        });
        uniquePeers.set(primaryStr, primaryKey);
      }
    }

    const peerKeys = [...uniquePeers.values()];
    const allInvolvedKeys = [...new Map<string, TelemetrySessionKey>([
      ...requestedSet.entries(),
      ...uniquePeers.entries(),
    ]).values()];

    const summaries = await telemetryProjectionService.linkedSessionSummaries(viewerScope, peerKeys);
    const taskCounts = await sessionTaskLinkService.sessionTaskCounts(viewerScope, allInvolvedKeys);

    const authReq = req as AuthRequest | undefined;
    const canReadTasks = authReq ? scopesSatisfy(authReq.scopes, 'tasks:read') : false;
    let peerLinkDetails = new Map<string, SessionTaskLinkDetail[]>();
    if (canReadTasks && authReq && peerKeys.length > 0) {
      const rawDetails = await sessionTaskLinkService.linkDetailsForSessions(viewerScope, peerKeys);
      const allTaskIds = [...new Set([...rawDetails.values()].flat().map((d) => d.taskId))];
      const readableTasks = new Set(
        allTaskIds.length > 0
          ? await filterAuthorizedResources(authReq, 'read', allTaskIds, (id) => ({ type: 'task', id }))
          : [],
      );
      for (const [k, details] of rawDetails) {
        peerLinkDetails.set(k, details.filter((d) => readableTasks.has(d.taskId)));
      }
    }

    const nowMs = now.getTime();
    for (const pair of pairs) {
      const peerStr = telemetrySessionKeyString(pair.peerKeyObj);
      const summary = summaries.get(peerStr) ?? null;
      const details = peerLinkDetails.get(peerStr) ?? [];
      const selfCount = taskCounts.get(pair.selfKey) ?? 0;
      const peerCount = taskCounts.get(peerStr) ?? 0;
      const sharedTaskCount = Math.max(selfCount, peerCount, details.length);
      const list = out.get(pair.selfKey) ?? [];
      list.push({
        linkId: pair.linkId,
        connectorId: pair.peerKeyObj.connectorId,
        sourceProduct: pair.peerKeyObj.sourceProduct,
        sessionRef: pair.peerKeyObj.sessionRef,
        bindingSource: pair.bindingSource,
        firstLinkedAt: pair.firstLinkedAt,
        lastLinkedAt: pair.lastLinkedAt,
        state: summary ? deriveSessionState(nowMs, new Date(summary.lastSeenAt).getTime(), summary.lastPhase) : null,
        models: summary ? summary.models : [],
        efforts: summary ? summary.efforts : [],
        totalTokens: summary ? summary.allTokens : null,
        allTokens: summary ? summary.allTokens : null,
        allTokensUnknownConvention: summary ? summary.allTokensUnknownConvention : null,
        linkedTasks: details.map((d) => d.taskId),
        linkDetails: details,
        sharedTaskCount,
      });
      out.set(pair.selfKey, list);
    }
    return out;
  }

  /**
   * For `TaskSessionActivityService` (detail === true only): resolve verified
   * cross-channel native sessions connected to a Task's linked sessions,
   * deduplicated per `(connectorId, sourceProduct, sessionRef)` with exact
   * `sharedTaskCount` so multi-task sessions are never double-counted or billed
   * solely to one Task.
   */
  async connectedPeersForTaskLinks(
    viewerScope: TelemetryReadScope,
    linkedKeys: readonly TelemetrySessionKey[],
    now: Date = new Date(),
  ): Promise<{
    byLinkedKey: Map<string, TaskConnectedNativePeer[]>;
    deduplicatedSummaries: Map<string, { summary: TelemetryLinkedSessionSummary; sharedTaskCount: number }>;
  }> {
    const byLinkedKey = new Map<string, TaskConnectedNativePeer[]>();
    const deduplicatedSummaries = new Map<string, { summary: TelemetryLinkedSessionSummary; sharedTaskCount: number }>();
    const rows = await this.queryActiveLinksForKeys(viewerScope, linkedKeys);
    if (rows.length === 0) return { byLinkedKey, deduplicatedSummaries };

    const requestedSet = new Set(linkedKeys.map(telemetrySessionKeyString));
    const pairs: Array<{ selfKey: string; peerKey: TelemetrySessionKey; linkId: string; bindingSource: SessionChannelBindingSource }> = [];
    const peerKeys = new Map<string, TelemetrySessionKey>();

    for (const row of rows) {
      const connectorId = String(row.connector_id);
      const primaryKey: TelemetrySessionKey = {
        connectorId,
        sourceProduct: String(row.primary_product),
        sessionRef: String(row.primary_session_ref),
      };
      const pairedKey: TelemetrySessionKey = {
        connectorId,
        sourceProduct: String(row.paired_product),
        sessionRef: String(row.paired_session_ref),
      };
      const pStr = telemetrySessionKeyString(primaryKey);
      const qStr = telemetrySessionKeyString(pairedKey);
      const bSource = (SESSION_CHANNEL_BINDING_SOURCES as readonly string[]).includes(String(row.binding_source))
        ? String(row.binding_source) as SessionChannelBindingSource
        : 'mcp_bootstrap_attestation';
      if (requestedSet.has(pStr)) {
        pairs.push({ selfKey: pStr, peerKey: pairedKey, linkId: String(row.id), bindingSource: bSource });
        peerKeys.set(qStr, pairedKey);
      }
      if (requestedSet.has(qStr)) {
        pairs.push({ selfKey: qStr, peerKey: primaryKey, linkId: String(row.id), bindingSource: bSource });
        peerKeys.set(pStr, primaryKey);
      }
    }

    const peerKeyList = [...peerKeys.values()];
    const summaries = await telemetryProjectionService.linkedSessionSummaries(viewerScope, peerKeyList);
    const taskCounts = await sessionTaskLinkService.sessionTaskCounts(viewerScope, [...linkedKeys, ...peerKeyList]);
    const nowMs = now.getTime();

    for (const p of pairs) {
      const peerStr = telemetrySessionKeyString(p.peerKey);
      const summary = summaries.get(peerStr);
      if (!summary) continue;
      const sharedTaskCount = Math.max(taskCounts.get(p.selfKey) ?? 0, taskCounts.get(peerStr) ?? 0);
      const list = byLinkedKey.get(p.selfKey) ?? [];
      list.push({
        linkId: p.linkId,
        connectorId: p.peerKey.connectorId,
        sourceProduct: p.peerKey.sourceProduct,
        sessionRef: p.peerKey.sessionRef,
        bindingSource: p.bindingSource,
        state: deriveSessionState(nowMs, new Date(summary.lastSeenAt).getTime(), summary.lastPhase),
        models: [...summary.models],
        efforts: [...summary.efforts],
        allTokens: summary.allTokens,
        allTokensUnknownConvention: summary.allTokensUnknownConvention,
        cost: summary.cost.map((c) => ({ ...c })),
        sharedTaskCount,
      });
      byLinkedKey.set(p.selfKey, list);
      if (!deduplicatedSummaries.has(peerStr)) {
        deduplicatedSummaries.set(peerStr, { summary, sharedTaskCount });
      }
    }
    return { byLinkedKey, deduplicatedSummaries };
  }
}

export const sessionChannelLinkService = new SessionChannelLinkService();
