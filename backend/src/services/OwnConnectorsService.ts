// OwnConnectorsService — the read model behind `GET /principals/me/connectors`
// (card 653be44f, owner design record 99d6b0ad §3.1, AUTHZ 4d961e37 §9.2).
//
// WHY THIS EXISTS. The day-one flow needs the caller's OWN chain and nothing
// else: the Connectors an Account created, the credentials under each, and the
// Agents minted beneath them. Neither existing read serves that shape —
// `GET /principals` lists the WHOLE directory (principals:read) and
// `GET /services` filters by object grants, which a self-registered Connector
// row carries none of, so an Account cannot see its own Connector there.
//
// AUTHORITY. This module adds NONE. It is a read, keyed strictly on the
// caller's own principal id, and every row it returns is already reachable to
// a `principals:read` caller through `GET /principals` +
// `GET /principals/{id}/credentials` (the AZ-S4 own-subtree arm). Concealment
// is structural rather than checked: there is no id parameter to guess, and
// the query is anchored on `parent_principal_id = <the caller>`.
//
// SECRETS. No secret, ciphertext or hash is selected here. `secret_ciphertext`
// appears only as a NULL test, exactly as `PrincipalService.listCredentials`
// does it.
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { validateRules, AccessProfileError, type ProfileRule } from './AccessProfileService';
import { auditService, type AuditActor } from './AuditService';
import { authorizationRepository } from './AuthorizationRepository';
import { delegationService, oauthChainFlagsSql, parseOwnExpression, type ChainLink, type DelegationChain } from './DelegationService';
import { stepUpService } from './StepUpService';
import { rulesCoveredWithCoordinates, sourcesFromRules, withImpliedVerbs } from '../utils/authorityContainment';
import {
  DeviceNameError,
  resolveDistinctReportedHostnames,
  sanitizeDeviceName,
  type ReportedHostnameObservation,
} from '../utils/deviceName';
import {
  connectorDeviceBindingService,
  type ConnectorDeviceInventoryEntry,
} from './ConnectorDeviceBindingService';
import {
  connectorAlertsService,
  isExpiryStaleAlertsEnabled,
  type ConnectorStaleAlertRow,
} from './ConnectorAlertsService';

export type CredentialUiState = 'live' | 'graced' | 'replaced' | 'expired' | 'revoked';

export interface OwnConnectorCredential {
  id: string;
  keyId: string | null;
  label: string | null;
  scopes: string[];
  narrowedScopes: string[];
  effectiveScopes: string[];
  scopeSource: 'account-role' | 'credential';
  transport: string;
  createdAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  graceUntil: string | null;
  revealCount: number;
  revealable: boolean;
  /** Enumerated lifecycle word the UI renders; never derived in the client. */
  state: CredentialUiState;
  /**
   * CLI step-up design C15 (slice CS-3): when the owning Account enabled this
   * Connector credential as a CLI hand-off requester, else null. Read here so
   * the dashboard's control shows the state it changes; it is set and cleared
   * only by POST /credentials/:id/cli-handoff-requester (stored session, step-up).
   */
  cliHandoffRequesterAt: string | null;
}

export interface OwnConnectorAgent {
  id: string;
  handle: string;
  displayName: string | null;
  status: string;
  lastSeenAt: string | null;
  boundTaskId: string | null;
  mintedUnderWarrantId: string | null;
  terminatedAt: string | null;
  credentials: OwnConnectorCredential[];
}

export interface OwnConnectorObjectCap {
  mode: 'parent' | 'none' | 'projects' | 'custom';
  rules: ProfileRule[];
  projectIds: string[];
}

export type ConnectorObjectCapInput = 'parent' | { projectIds: string[] } | ProfileRule[];

export const CONNECTOR_OBJECT_CAP_WIDEN_ACTION = 'connector.object_cap.widen' as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CANONICAL_PROJECT_TYPES = ['project', 'task', 'phase'] as const;
const CANONICAL_PROJECT_VERB_SETS: readonly (readonly string[])[] = [
  ['admin', 'read', 'write'],
  ['read', 'write'],
];

export class ConnectorObjectCapError extends Error {
  readonly status: number;
  readonly code: string;
  readonly field?: string;
  constructor(status: number, code: string, message: string, field?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

export function canonicalizeObjectCapInput(rawObjects: unknown): 'parent' | ProfileRule[] {
  if (rawObjects === 'parent') return 'parent';
  if (Array.isArray(rawObjects)) {
    if (rawObjects.length === 0) return [];
    try {
      const validated = validateRules(rawObjects);
      return validated.map((rule) => ({
        ...rule,
        selectorIds: [...new Set(rule.selectorIds.map((id) => id.toLowerCase()))],
      }));
    } catch (e: any) {
      const msg = e instanceof AccessProfileError ? e.message : 'Invalid object cap rules';
      throw new ConnectorObjectCapError(422, 'INVALID_OBJECT_CAP', msg, 'objects');
    }
  }
  if (rawObjects && typeof rawObjects === 'object') {
    const obj = rawObjects as Record<string, unknown>;
    const extra = Object.keys(obj).filter((k) => k !== 'projectIds');
    if (extra.length > 0 || !('projectIds' in obj)) {
      throw new ConnectorObjectCapError(422, 'INVALID_OBJECT_CAP', "objects object form accepts only { projectIds }", 'objects');
    }
    if (!Array.isArray(obj.projectIds)) {
      throw new ConnectorObjectCapError(422, 'INVALID_OBJECT_CAP', 'objects.projectIds must be an array of project UUIDs', 'objects');
    }
    if (obj.projectIds.length > 500) {
      throw new ConnectorObjectCapError(422, 'INVALID_OBJECT_CAP', 'objects.projectIds must contain at most 500 entries', 'objects');
    }
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const raw of obj.projectIds) {
      if (typeof raw !== 'string' || !UUID_RE.test(raw)) {
        throw new ConnectorObjectCapError(422, 'INVALID_OBJECT_CAP', 'objects.projectIds entries must be full UUIDs', 'objects');
      }
      const lower = raw.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        ids.push(lower);
      }
    }
    if (ids.length === 0) return [];
    const expanded: ProfileRule[] = [
      { resourceType: 'project', selectorForm: 'exact', selectorIds: ids, verbs: ['read', 'write', 'admin'] },
      { resourceType: 'task', selectorForm: 'all-in-project', selectorIds: ids, verbs: ['read', 'write', 'admin'] },
      { resourceType: 'phase', selectorForm: 'all-in-project', selectorIds: ids, verbs: ['read', 'write', 'admin'] },
    ];
    try {
      return validateRules(expanded);
    } catch (e: any) {
      throw new ConnectorObjectCapError(422, 'INVALID_OBJECT_CAP', e instanceof AccessProfileError ? e.message : 'Invalid project object cap', 'objects');
    }
  }
  throw new ConnectorObjectCapError(422, 'INVALID_OBJECT_CAP', "objects must be 'parent', { projectIds }, or ProfileRule[]", 'objects');
}

function canonicalProjectIdsFromRules(rules: ProfileRule[]): string[] | null {
  if (rules.length !== CANONICAL_PROJECT_TYPES.length) return null;
  let expectedIds: string[] | null = null;
  let expectedVerbs: string[] | null = null;
  const byType = new Map<string, ProfileRule>();
  for (const r of rules) {
    if (byType.has(r.resourceType)) return null;
    byType.set(r.resourceType, r);
  }
  for (const t of CANONICAL_PROJECT_TYPES) {
    const rule = byType.get(t);
    if (!rule) return null;
    const wantForm = t === 'project' ? 'exact' : 'all-in-project';
    if (rule.selectorForm !== wantForm || rule.selectorIds.length === 0) return null;
    const verbs = [...new Set(rule.verbs)].sort();
    if (!CANONICAL_PROJECT_VERB_SETS.some((allowed) => verbs.length === allowed.length && allowed.every((v, i) => verbs[i] === v))) {
      return null;
    }
    if (!expectedVerbs) expectedVerbs = verbs;
    else if (verbs.length !== expectedVerbs.length || !verbs.every((v, i) => v === expectedVerbs![i])) return null;
    const ids = [...new Set(rule.selectorIds.map((id) => id.toLowerCase()))].sort();
    if (!expectedIds) expectedIds = ids;
    else if (ids.length !== expectedIds.length || !ids.every((id, i) => id === expectedIds![i])) return null;
  }
  return expectedIds;
}

export function summarizeObjectCap(ownExpression: unknown, sourceTag?: string | null): OwnConnectorObjectCap {
  const parsed = parseOwnExpression(ownExpression);
  if (!parsed) {
    return sourceTag && sourceTag.startsWith('oauth:')
      ? { mode: 'none', rules: [], projectIds: [] }
      : { mode: 'parent', rules: [], projectIds: [] };
  }
  if (parsed.objects === 'parent') {
    return { mode: 'parent', rules: [], projectIds: [] };
  }
  const rules = Array.isArray(parsed.objects) ? parsed.objects : [];
  if (rules.length === 0) {
    return { mode: 'none', rules: [], projectIds: [] };
  }
  const projectIds = canonicalProjectIdsFromRules(rules);
  if (projectIds) {
    return { mode: 'projects', rules, projectIds };
  }
  return { mode: 'custom', rules, projectIds: [] };
}

export async function isObjectCapNarrowingOrEqual(
  client: PoolClient,
  before: 'parent' | ProfileRule[],
  after: 'parent' | ProfileRule[],
): Promise<boolean> {
  if (before === 'parent') return true;
  if (after === 'parent') return false;
  if (after.length === 0) return true;
  if (before.length === 0) return false;
  const res = await rulesCoveredWithCoordinates(
    client,
    withImpliedVerbs(sourcesFromRules(before)),
    after,
  );
  return res.covered;
}

function hasLiveShape(resourceType: ProfileRule['resourceType']): boolean {
  try {
    authorizationRepository.sqlResource(resourceType);
    return true;
  } catch {
    return false;
  }
}

export async function assertAccountReadsReferencedObjects(
  client: PoolClient,
  account: { id: string; handle?: string | null; role: string | null },
  rules: ProfileRule[],
): Promise<void> {
  const idsByType = new Map<ProfileRule['resourceType'], Set<string>>();
  for (const rule of rules) {
    // R2-N1 / §2.2 step 5: probe only exact and all-in-project IDs on live-shaped
    // resource types (skip all-except exclusions and surface/plugin types).
    if (rule.selectorForm !== 'exact' && rule.selectorForm !== 'all-in-project') continue;
    if (rule.selectorIds.length === 0) continue;
    const targetType = rule.selectorForm === 'all-in-project' ? 'project' : rule.resourceType;
    if (!hasLiveShape(targetType)) continue;
    let bucket = idsByType.get(targetType);
    if (!bucket) {
      bucket = new Set<string>();
      idsByType.set(targetType, bucket);
    }
    for (const rawId of rule.selectorIds) {
      bucket.add(rawId.toLowerCase());
    }
  }
  for (const [resourceType, idSet] of idsByType.entries()) {
    const ids = [...idSet];
    if (ids.length === 0) continue;
    const readable = await authorizationRepository.authorizedIds(
      {
        principalId: account.id,
        handle: account.handle ?? account.id,
        role: account.role ?? 'user',
        scopes: null,
        authenticated: true,
      },
      resourceType,
      ids,
      'read',
      client,
    );
    const readableLower = new Set([...readable].map((id) => id.toLowerCase()));
    if (readableLower.size !== ids.length || ids.some((id) => !readableLower.has(id))) {
      throw new ConnectorObjectCapError(
        403,
        'OBJECT_CAP_TARGET_NOT_READABLE',
        `One or more referenced ${resourceType} targets do not exist or cannot be read by this Account`,
        'objects',
      );
    }
  }
}

export interface OwnConnector {
  connectorOrigin?: 'registry' | 'oauth';
  objectCap?: OwnConnectorObjectCap;
  ownerControl?: boolean;
  /** The Connector principal (layer 2 of the identity chain). */
  principalId: string;
  handle: string;
  displayName: string | null;
  status: string;
  lastSeenAt: string | null;
  purpose: string | null;
  /** The paired registry row (A17.2: one Connector, one `services` row). */
  service: {
    id: string;
    slug: string;
    name: string;
    /** Verbatim registration text. The client maps it; the server never does. */
    description: string;
    status: string;
    runtimeMode: string;
    createdAt: string | null;
    revision?: string | null;
    decisionWakeEnabled?: boolean;
    selectability?: 'personal' | 'on_approval' | 'shared';
    automationMarked?: boolean;
    automationMarkStored?: boolean;
    automationMarkDerived?: boolean;
    automationMarkedByPrincipalId?: string | null;
    automationMarkedAt?: string | null;
  };
  deviceName?: string | null;
  shareOsHostname?: boolean;
  effectiveDevice?: string | null;
  deviceSource?: 'manual' | 'reported' | null;
  reportedHostnames?: string[];
  multipleHostnamesDetected?: boolean;
  verifiedDevice?: ConnectorDeviceInventoryEntry;
  staleAlertMuted?: boolean;
  telemetryTier?: string | null;
  staleTelemetry?: { lastSuccessAt: string; since: string; state: 'stale' } | null;
  credentials: OwnConnectorCredential[];
  agents: OwnConnectorAgent[];
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function parseScopes(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * The credential states, decided in ONE place from the row's own timestamps and
 * evaluated against a single `now` so two credentials in the same response
 * cannot disagree about what time it is.
 *
 * THE ORDER AND THE BOUNDARIES MIRROR `utils/credentialAcceptance.ts:133-143`,
 * which is the predicate that actually decides whether a credential
 * authenticates — revoked, then expiry at `<= now`, then the §7.3 grace
 * watermark at `<= now`. They are written the same way round on purpose: a
 * screen that disagrees with the door is worse than a screen that says nothing.
 *
 * `replaced` is the state this function used to get wrong. A rotated
 * predecessor sits in a grace window and genuinely still works UNTIL
 * `grace_until`; at that instant the door starts answering
 * `CREDENTIAL_GRACE_ELAPSED`. Reporting a non-null `grace_until` as `graced`
 * therefore told a person their credential was "replaced, still working" when
 * it had already stopped working. `graced` now means only the live half of that
 * window, and `replaced` is the dead half.
 *
 * `live` is the residue, never a default guess.
 */
export function credentialState(
  row: { revokedAt: string | null; graceUntil: string | null; expiresAt: string | null },
  now: number,
): CredentialUiState {
  if (row.revokedAt) return 'revoked';
  if (row.expiresAt && Date.parse(row.expiresAt) <= now) return 'expired';
  if (row.graceUntil) return Date.parse(row.graceUntil) <= now ? 'replaced' : 'graced';
  return 'live';
}

function mapCredential(
  row: Record<string, unknown>,
  now: number,
  chain: DelegationChain | null,
  accountRole: string | null,
): OwnConnectorCredential {
  const storedScopes = parseScopes(row.scopes);
  const rawNarrowed = parseScopes(row.narrowed_scopes);
  const inForce = chain
    ? delegationService.scopesInForce(chain, row, accountRole)
    : {
        scopes: storedScopes.filter((s) => !rawNarrowed.includes(s)),
        source: 'credential' as const,
        narrowed: rawNarrowed,
      };
  const base = {
    id: String(row.id),
    keyId: row.key_id === null || row.key_id === undefined ? null : String(row.key_id),
    label: row.label === null || row.label === undefined ? null : String(row.label),
    scopes: storedScopes,
    narrowedScopes: inForce.narrowed,
    effectiveScopes: inForce.scopes,
    scopeSource: inForce.source,
    transport: row.transport ? String(row.transport) : 'any',
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    revokedAt: iso(row.revoked_at),
    lastUsedAt: iso(row.last_used_at),
    graceUntil: iso(row.grace_until),
    revealCount: Number(row.reveal_count ?? 0),
    revealable: Boolean(row.revealable) && !row.revoked_at && !row.grace_until,
    cliHandoffRequesterAt: iso(row.cli_handoff_requester_at),
  };
  return { ...base, state: credentialState(base, now) };
}

const CREDENTIAL_COLUMNS = `id, principal_id, key_id, label, scopes, narrowed_scopes, metadata, created_at, expires_at,
         revoked_at, last_used_at, reveal_count, grace_until, transport, cli_handoff_requester_at,
         secret_ciphertext IS NOT NULL AS revealable`;

export class OwnConnectorsService {
  /**
   * Every Connector owned by `accountId`, with its credentials and the Agents
   * minted beneath it. Three bounded queries, never one per row.
   */
  async listForAccount(accountId: string, now: number = Date.now()): Promise<OwnConnector[]> {
    const connectorRows = await pool.query(
      `SELECT p.id, p.handle, p.display_name, p.status, p.last_seen_at, p.purpose, p.owner_control_account_id,
              p.device_name, p.share_os_hostname,
              p.own_expression, p.bound_task_id, p.legacy_identity, p.source_tag,
              ${oauthChainFlagsSql('p')},
              acct.kind AS account_kind, acct.role AS account_role, acct.status AS account_status, acct.legacy_identity AS account_legacy_identity,
              s.id AS service_id, s.slug, s.name, s.description, s.kind AS service_kind,
              s.status AS service_status, s.runtime_mode, s.created_at AS service_created_at,
              s.revision AS service_revision, s.decision_wake_enabled, s.selectability,
              s.automation_marked, s.automation_marked_by_principal_id, s.automation_marked_at,
              s.telemetry_tier, p.stale_alert_muted
         FROM principals p
         JOIN principals acct ON acct.id = p.parent_principal_id
         LEFT JOIN services s ON s.principal_id = p.id
        WHERE p.parent_principal_id = $1
          AND p.kind = 'service'
          AND (
            s.kind = 'connector'
            OR (s.id IS NULL AND p.source_tag LIKE 'oauth:%')
          )
          AND NOT EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = p.id)
        ORDER BY COALESCE(s.name, p.display_name, p.handle) ASC, COALESCE(s.slug, p.handle) ASC`,
      [accountId],
    );
    if (connectorRows.rows.length === 0) return [];

    const connectorIds = connectorRows.rows.map((row) => String(row.id));
    const agentRows = await pool.query(
      `SELECT id, handle, display_name, status, last_seen_at, parent_principal_id,
              bound_task_id, minted_under_warrant_id, terminated_at, own_expression, legacy_identity
         FROM principals
        WHERE parent_principal_id = ANY($1::uuid[]) AND kind = 'agent'
        ORDER BY created_at DESC`,
      [connectorIds],
    );
    const agentIds = agentRows.rows.map((row) => String(row.id));

    const credentialRows = await pool.query(
      `SELECT ${CREDENTIAL_COLUMNS}
         FROM principal_credentials
        WHERE principal_id = ANY($1::uuid[]) AND credential_type NOT IN ('password', 'obo_token')
        ORDER BY created_at DESC`,
      [[...connectorIds, ...agentIds]],
    );

    const hostnameRows = await pool.query(
      `SELECT connector_id, hostname, observed_at
         FROM (
           SELECT f.principal_id AS connector_id,
                  COALESCE(NULLIF(BTRIM(f.payload->>'device'), ''), NULLIF(BTRIM(f.payload->>'hostname'), '')) AS hostname,
                  f.received_at AS observed_at
             FROM telemetry_frames f
            WHERE f.principal_id = ANY($1::uuid[])
              AND f.received_at >= NOW() - INTERVAL '30 days'
           UNION ALL
           SELECT r.connector_principal_id AS connector_id,
                  COALESCE(NULLIF(BTRIM(r.claim_device_name), ''), NULLIF(BTRIM(r.used_by_device), '')) AS hostname,
                  COALESCE(r.used_at, r.approved_at, r.claimed_at, r.created_at) AS observed_at
             FROM connector_pairing_reservations r
            WHERE r.connector_principal_id = ANY($1::uuid[])
              AND r.state IN ('used', 'approved', 'awaiting_approval')
              AND COALESCE(r.used_at, r.approved_at, r.claimed_at, r.created_at) >= NOW() - INTERVAL '30 days'
           UNION ALL
           SELECT pc.principal_id AS connector_id,
                  NULLIF(BTRIM(pc.metadata->>'pairedDevice'), '') AS hostname,
                  pc.created_at AS observed_at
             FROM principal_credentials pc
            WHERE pc.principal_id = ANY($1::uuid[])
              AND pc.revoked_at IS NULL
              AND (pc.expires_at IS NULL OR pc.expires_at > NOW())
              AND pc.metadata ? 'pairedDevice'
              AND pc.created_at >= NOW() - INTERVAL '30 days'
         ) h
        WHERE hostname IS NOT NULL
          AND LOWER(hostname) NOT IN ('unknown', 'unknown device')
        ORDER BY observed_at DESC`,
      [connectorIds],
    );
    const hostnameObsByConnector = new Map<string, ReportedHostnameObservation[]>();
    for (const hRow of hostnameRows.rows) {
      const cid = String(hRow.connector_id);
      const rawMs = hRow.observed_at ? Date.parse(String(hRow.observed_at)) : NaN;
      const list = hostnameObsByConnector.get(cid) ?? [];
      list.push({
        hostname: hRow.hostname,
        observedAtMs: Number.isFinite(rawMs) ? rawMs : null,
      });
      hostnameObsByConnector.set(cid, list);
    }

    const firstRow = connectorRows.rows[0] ?? {};
    const accountRole = firstRow.account_role === undefined || firstRow.account_role === null
      ? 'user'
      : String(firstRow.account_role);
    const accountLink: ChainLink = {
      principalId: accountId,
      kind: 'human',
      role: accountRole,
      status: firstRow.account_status ? String(firstRow.account_status) : 'active',
      parentPrincipalId: null,
      boundTaskId: null,
      legacyIdentity: Boolean(firstRow.account_legacy_identity),
      ownExpression: null,
      liveCredentialCount: 0,
      ownerControlAccountId: null,
    };

    const parseOwnOrParent = (raw: unknown) => {
      if (raw === undefined) return { scopes: 'parent' as const, objects: 'parent' as const };
      try {
        return parseOwnExpression(raw);
      } catch {
        return null;
      }
    };

    const chainsByPrincipal = new Map<string, DelegationChain>();
    const connectorLinksById = new Map<string, ChainLink>();
    for (const row of connectorRows.rows) {
      const cid = String(row.id);
      const link: ChainLink = {
        principalId: cid,
        kind: 'service',
        role: 'service',
        status: String(row.status),
        parentPrincipalId: accountId,
        boundTaskId: row.bound_task_id ? String(row.bound_task_id) : null,
        legacyIdentity: Boolean(row.legacy_identity),
        ownExpression: parseOwnOrParent(row.own_expression),
        liveCredentialCount: 1,
        ownerControlAccountId: row.owner_control_account_id ? String(row.owner_control_account_id) : null,
        // Review 4.6: the resolver's two OAuth facts, from the same SQL
        // definition, so this page agrees with the request path.
        ...(row.has_oauth_credential ? { hasOauthCredential: true } : {}),
        ...(row.has_live_oauth_main_transition ? { hasLiveOauthMainTransition: true } : {}),
      };
      connectorLinksById.set(cid, link);
      chainsByPrincipal.set(cid, {
        links: [link, accountLink],
        alive: link.status === 'active' && accountLink.status === 'active',
        deadReason: null,
      });
    }
    for (const row of agentRows.rows) {
      const aid = String(row.id);
      const parentId = String(row.parent_principal_id);
      const parentLink = connectorLinksById.get(parentId);
      if (!parentLink) continue;
      const agentLink: ChainLink = {
        principalId: aid,
        kind: 'agent',
        role: null,
        status: String(row.status),
        parentPrincipalId: parentId,
        boundTaskId: row.bound_task_id ? String(row.bound_task_id) : null,
        legacyIdentity: Boolean(row.legacy_identity),
        ownExpression: parseOwnOrParent(row.own_expression),
        liveCredentialCount: 1,
        ownerControlAccountId: null,
      };
      chainsByPrincipal.set(aid, {
        links: [agentLink, parentLink, accountLink],
        alive: agentLink.status === 'active' && parentLink.status === 'active' && accountLink.status === 'active',
        deadReason: null,
      });
    }

    const credentialsByPrincipal = new Map<string, OwnConnectorCredential[]>();
    for (const row of credentialRows.rows) {
      const key = String(row.principal_id);
      const list = credentialsByPrincipal.get(key) ?? [];
      list.push(mapCredential(row, now, chainsByPrincipal.get(key) ?? null, accountRole));
      credentialsByPrincipal.set(key, list);
    }

    const agentsByConnector = new Map<string, OwnConnectorAgent[]>();
    for (const row of agentRows.rows) {
      const key = String(row.parent_principal_id);
      const list = agentsByConnector.get(key) ?? [];
      list.push({
        id: String(row.id),
        handle: String(row.handle),
        displayName: row.display_name === null ? null : String(row.display_name),
        status: String(row.status),
        lastSeenAt: iso(row.last_seen_at),
        boundTaskId: row.bound_task_id === null ? null : String(row.bound_task_id),
        mintedUnderWarrantId: row.minted_under_warrant_id === null ? null : String(row.minted_under_warrant_id),
        terminatedAt: iso(row.terminated_at),
        credentials: credentialsByPrincipal.get(String(row.id)) ?? [],
      });
      agentsByConnector.set(key, list);
    }

    let verifiedByPrincipal = new Map<string, ConnectorDeviceInventoryEntry>();
    try {
      const inv = await connectorDeviceBindingService.listInventory({
        viewerAccountId: accountId,
        accountId,
        includeDraft: true,
        includeRetired: true,
      });
      verifiedByPrincipal = new Map(inv.items.map((item) => [item.connectorPrincipalId, item]));
    } catch {
      // Optional enrichment: keep listForAccount resilient in stripped DB mocks.
    }

    let staleByConnector = new Map<string, ConnectorStaleAlertRow>();
    if (isExpiryStaleAlertsEnabled() && connectorIds.length > 0) {
      try {
        staleByConnector = await connectorAlertsService.staleConnectorAlertMap(connectorIds, new Date(), pool);
      } catch {
        // Optional enrichment: keep listForAccount resilient in stripped DB mocks.
      }
    }

    const upgradeAtByConnector = new Map<string, number>();
    if (connectorIds.length > 0) {
      try {
        const upgradeRows = await pool.query(
          `WITH latest_ver AS (
             SELECT DISTINCT ON (connector_principal_id)
                    connector_principal_id,
                    installed_version
               FROM connector_client_components
              WHERE connector_principal_id = ANY($1::uuid[])
              ORDER BY connector_principal_id, reported_at DESC
           )
           SELECT ccc.connector_principal_id,
                  MIN(ccc.reported_at) AS upgrade_at
             FROM connector_client_components ccc
             JOIN latest_ver lv
               ON lv.connector_principal_id = ccc.connector_principal_id
              AND lv.installed_version = ccc.installed_version
            GROUP BY ccc.connector_principal_id`,
          [connectorIds],
        );
        for (const uRow of upgradeRows.rows) {
          const ms = uRow.upgrade_at ? Date.parse(String(uRow.upgrade_at)) : NaN;
          if (Number.isFinite(ms)) {
            upgradeAtByConnector.set(String(uRow.connector_principal_id), ms);
          }
        }
      } catch {
        // Optional enrichment: keep listForAccount resilient in stripped DB mocks.
      }
    }

    return connectorRows.rows.map((row) => {
      const isRegistry = row.service_id !== null && row.service_id !== undefined;
      const serviceKind = row.service_kind ? String(row.service_kind) : (isRegistry ? 'connector' : null);
      const isConnectorKind = serviceKind === 'connector' || serviceKind === 'gateway';
      const ownerKind = row.account_kind ? String(row.account_kind) : null;
      const storedMark = Boolean(row.automation_marked);
      const derivedMark = isConnectorKind && ownerKind !== null && ownerKind !== 'human';
      const automationMarked = isConnectorKind ? (storedMark || derivedMark) : false;
      const sourceTag = row.source_tag === null || row.source_tag === undefined ? null : String(row.source_tag);
      const deviceName = row.device_name === null || row.device_name === undefined ? null : String(row.device_name);
      const shareOsHostname = row.share_os_hostname === undefined || row.share_os_hostname === null ? true : Boolean(row.share_os_hostname);
      const verifiedDevice = verifiedByPrincipal.get(String(row.id));
      const singleConfirmedDevice = Boolean(
        verifiedDevice
        && verifiedDevice.bindingState === 'confirmed'
        && verifiedDevice.deviceFingerprintShort
        && !verifiedDevice.launchBlockers.includes('binding_conflicting'),
      );
      const rawHostnameObs = hostnameObsByConnector.get(String(row.id)) ?? [];
      const reportedHostnames = shareOsHostname
        ? resolveDistinctReportedHostnames(rawHostnameObs, {
            latestClientUpgradeAtMs: upgradeAtByConnector.get(String(row.id)) ?? null,
            singleConfirmedDevice,
          })
        : [];
      const effectiveDevice = deviceName ?? (shareOsHostname ? (reportedHostnames[0] ?? null) : null);
      const deviceSource: 'manual' | 'reported' | null = deviceName
        ? 'manual'
        : (shareOsHostname && reportedHostnames.length > 0 ? 'reported' : null);
      return {
        connectorOrigin: isRegistry ? 'registry' : 'oauth',
        deviceName,
        shareOsHostname,
        effectiveDevice,
        deviceSource,
        reportedHostnames,
        multipleHostnamesDetected: shareOsHostname && reportedHostnames.length > 1,
        objectCap: summarizeObjectCap(row.own_expression, sourceTag),
        principalId: String(row.id),
        ownerControl: row.owner_control_account_id === accountId,
        handle: String(row.handle),
        displayName: row.display_name === null ? null : String(row.display_name),
        status: String(row.status),
        lastSeenAt: iso(row.last_seen_at),
        purpose: row.purpose === null || row.purpose === undefined ? null : String(row.purpose),
        service: isRegistry
          ? {
              id: String(row.service_id),
              slug: String(row.slug),
              name: String(row.name),
              description: row.description === null || row.description === undefined ? '' : String(row.description),
              status: String(row.service_status),
              runtimeMode: String(row.runtime_mode),
              createdAt: iso(row.service_created_at),
              revision: row.service_revision ? String(row.service_revision) : null,
              decisionWakeEnabled: Boolean(row.decision_wake_enabled),
              selectability: (row.selectability as 'personal' | 'on_approval' | 'shared') ?? 'personal',
              automationMarked,
              automationMarkStored: isConnectorKind ? storedMark : false,
              automationMarkDerived: isConnectorKind ? (!storedMark && derivedMark) : false,
              automationMarkedByPrincipalId: row.automation_marked_by_principal_id ? String(row.automation_marked_by_principal_id) : null,
              automationMarkedAt: iso(row.automation_marked_at),
            }
          : {
              id: String(row.id),
              slug: String(row.handle),
              name: String(row.display_name || row.handle),
              description: row.purpose ? String(row.purpose) : 'OAuth 2.1 client',
              status: String(row.status),
              runtimeMode: 'oauth',
              createdAt: null,
              revision: null,
              decisionWakeEnabled: false,
              selectability: 'personal',
              automationMarked: false,
              automationMarkStored: false,
              automationMarkDerived: false,
              automationMarkedByPrincipalId: null,
              automationMarkedAt: null,
            },
        credentials: credentialsByPrincipal.get(String(row.id)) ?? [],
        agents: agentsByConnector.get(String(row.id)) ?? [],
        staleAlertMuted: Boolean(row.stale_alert_muted),
        ...(row.telemetry_tier !== undefined
          ? { telemetryTier: row.telemetry_tier ? String(row.telemetry_tier) : null }
          : {}),
        ...(staleByConnector.has(String(row.id).toLowerCase())
          ? {
              staleTelemetry: {
                lastSuccessAt: staleByConnector.get(String(row.id).toLowerCase())!.lastSuccessAt,
                since: staleByConnector.get(String(row.id).toLowerCase())!.since,
                state: 'stale' as const,
              },
            }
          : {}),
        ...(verifiedByPrincipal.has(String(row.id))
          ? { verifiedDevice: verifiedByPrincipal.get(String(row.id)) }
          : {}),
      };
    });
  }

  async loadLockedOwnerAndConnectorForObjectCap(
    client: PoolClient,
    humanId: string,
    connectorId: string,
  ): Promise<{ human: any; connector: any; connectorOrigin: 'registry' | 'oauth' }> {
    const rows = await client.query(
      `SELECT id, kind, handle, display_name, role, status, parent_principal_id,
              legacy_identity, bound_task_id, source_tag, own_expression, owner_control_account_id
         FROM principals
        WHERE id = ANY($1::uuid[])
        ORDER BY id FOR UPDATE`,
      [[humanId, connectorId]],
    );
    const human = rows.rows.find((row: any) => String(row.id).toLowerCase() === humanId.toLowerCase());
    const connector = rows.rows.find((row: any) => String(row.id).toLowerCase() === connectorId.toLowerCase());
    if (!human || human.kind !== 'human' || human.status !== 'active' || human.parent_principal_id || human.legacy_identity) {
      throw new ConnectorObjectCapError(403, 'OWNER_SESSION_REQUIRED', 'Only an active, parentless human Account may edit Connector object access');
    }
    if (!connector || connector.kind !== 'service' || connector.legacy_identity || connector.bound_task_id
      || String(connector.parent_principal_id ?? '').toLowerCase() !== String(human.id).toLowerCase()) {
      throw new ConnectorObjectCapError(403, 'OWN_CONNECTOR_REQUIRED', 'Only a direct Service Connector of this Account may have its object access edited');
    }
    const svcRes = await client.query(
      `SELECT id, kind FROM services WHERE principal_id = $1`,
      [connector.id],
    );
    const svc = svcRes.rows[0];
    const isRegistryConnector = svc && svc.kind === 'connector';
    const isOauthConnector = !svc && typeof connector.source_tag === 'string' && connector.source_tag.startsWith('oauth:');
    if (!isRegistryConnector && !isOauthConnector) {
      throw new ConnectorObjectCapError(403, 'OWN_CONNECTOR_REQUIRED', 'Only a registry or OAuth Connector of this Account may have its object access edited');
    }
    const holdEnrolment = await client.query(
      `SELECT 1 FROM connector_hold_enrolments WHERE connector_id = $1 LIMIT 1`,
      [connector.id],
    );
    if (holdEnrolment.rows.length > 0) {
      throw new ConnectorObjectCapError(403, 'OWN_CONNECTOR_REQUIRED', 'Enrolled hold Connectors cannot have object access edited');
    }
    if (connector.status !== 'active') {
      throw new ConnectorObjectCapError(409, 'CONNECTOR_INACTIVE', 'Cannot update object access for an inactive Connector');
    }
    return {
      human,
      connector,
      connectorOrigin: isRegistryConnector ? 'registry' : 'oauth',
    };
  }

  async updateConnectorObjectCapWithin(
    client: PoolClient,
    input: {
      human: any;
      connector: any;
      rawObjects: unknown;
      reason?: string;
      stepUp: { kind: 'token'; token: string | null } | { kind: 'approval'; approvalId: string };
      actor: AuditActor;
      decisionLedger?: Record<string, unknown>;
    },
  ): Promise<{
    connectorId: string;
    before: 'parent' | ProfileRule[];
    after: 'parent' | ProfileRule[];
    objectCap: OwnConnectorObjectCap;
    widened: boolean;
    ownExpression: { scopes: 'parent' | string[]; objects: 'parent' | ProfileRule[] };
  }> {
    const { human, connector } = input;
    if (!human || human.kind !== 'human' || human.status !== 'active' || human.parent_principal_id || human.legacy_identity) {
      throw new ConnectorObjectCapError(403, 'OWNER_SESSION_REQUIRED', 'Only an active, parentless human Account may edit Connector object access');
    }
    if (!connector || connector.kind !== 'service' || connector.legacy_identity || connector.bound_task_id
      || String(connector.parent_principal_id ?? '').toLowerCase() !== String(human.id).toLowerCase()) {
      throw new ConnectorObjectCapError(403, 'OWN_CONNECTOR_REQUIRED', 'Only a direct Service Connector of this Account may have its object access edited');
    }
    if (connector.status !== 'active') {
      throw new ConnectorObjectCapError(409, 'CONNECTOR_INACTIVE', 'Cannot update object access for an inactive Connector');
    }
    const nextObjects = canonicalizeObjectCapInput(input.rawObjects);
    if (connector.owner_control_account_id !== null && connector.owner_control_account_id !== undefined && nextObjects !== 'parent') {
      throw new ConnectorObjectCapError(
        409,
        'MAIN_CONNECTOR_REQUIRES_PARENT_OBJECTS',
        "An appointed Main Connector inherits all Account items and must keep objects: 'parent'; withdraw Main appointment first",
        'objects',
      );
    }
    if (Array.isArray(nextObjects) && nextObjects.length > 0) {
      await assertAccountReadsReferencedObjects(
        client,
        { id: String(human.id), role: human.role ?? null },
        nextObjects,
      );
    }
    const sourceTag = connector.source_tag === null || connector.source_tag === undefined ? null : String(connector.source_tag);
    const parsedBefore = parseOwnExpression(connector.own_expression);
    const beforeObjects: 'parent' | ProfileRule[] = parsedBefore
      ? parsedBefore.objects
      : (sourceTag && sourceTag.startsWith('oauth:') ? [] : 'parent');

    const narrowing = await isObjectCapNarrowingOrEqual(client, beforeObjects, nextObjects);
    if (!narrowing && input.stepUp.kind === 'token') {
      await stepUpService.consume(client, {
        token: input.stepUp.token ?? '',
        principalId: String(human.id),
        action: CONNECTOR_OBJECT_CAP_WIDEN_ACTION,
        targetId: String(connector.id).toLowerCase(),
      });
    }

    const updatedRes = await client.query(
      `UPDATE principals
          SET own_expression = CASE
                WHEN own_expression IS NULL
                  THEN jsonb_build_object('scopes', $2::jsonb, 'objects', $3::jsonb)
                ELSE jsonb_set(own_expression, '{objects}', $3::jsonb, true)
              END,
              updated_at = now()
        WHERE id = $1
        RETURNING own_expression`,
      [
        connector.id,
        JSON.stringify(sourceTag && sourceTag.startsWith('oauth:') ? [] : 'parent'),
        JSON.stringify(nextObjects),
      ],
    );
    const savedParsed = parseOwnExpression(updatedRes.rows[0]?.own_expression) ?? {
      scopes: sourceTag && sourceTag.startsWith('oauth:') ? [] : 'parent',
      objects: nextObjects,
    };
    const objectCap = summarizeObjectCap(updatedRes.rows[0]?.own_expression, sourceTag);
    await auditService.record({
      action: 'connector.object_cap.edit',
      actor: input.actor,
      resourceType: 'principal',
      resourceId: String(connector.id),
      metadata: {
        accountPrincipalId: String(human.id),
        before: beforeObjects,
        after: nextObjects,
        objectCap,
        widened: !narrowing,
        reason: input.reason ?? '',
        ...(input.decisionLedger ? { decisionLedger: input.decisionLedger } : {}),
      },
    }, client);

    return {
      connectorId: String(connector.id),
      before: beforeObjects,
      after: nextObjects,
      objectCap,
      widened: !narrowing,
      ownExpression: savedParsed,
    };
  }

  async updateDeviceSettings(
    client: PoolClient,
    input: {
      connectorId: string;
      accountPrincipalId: string;
      deviceName?: unknown;
      shareOsHostname?: unknown;
      actor: AuditActor;
    },
  ): Promise<{ connectorId: string; deviceName: string | null; shareOsHostname: boolean }> {
    const connRes = await client.query(
      `SELECT id, kind, parent_principal_id, status, legacy_identity, bound_task_id, device_name, share_os_hostname
         FROM principals
        WHERE id = $1
          FOR UPDATE`,
      [input.connectorId.toLowerCase()],
    );
    const connector = connRes.rows[0];
    if (
      !connector ||
      connector.kind !== 'service' ||
      connector.legacy_identity ||
      connector.bound_task_id ||
      String(connector.parent_principal_id ?? '').toLowerCase() !== input.accountPrincipalId.toLowerCase()
    ) {
      throw new ConnectorObjectCapError(404, 'CONNECTOR_NOT_FOUND', 'Connector was not found under this Account');
    }
    if (connector.status !== 'active') {
      throw new ConnectorObjectCapError(409, 'CONNECTOR_NOT_ACTIVE', 'Device settings can only be changed on an active Connector');
    }

    let nextDeviceName: string | null = connector.device_name ? String(connector.device_name) : null;
    let hasDeviceName = false;
    if (input.deviceName !== undefined) {
      hasDeviceName = true;
      try {
        nextDeviceName = sanitizeDeviceName(input.deviceName, 'deviceName');
      } catch (e) {
        const msg = e instanceof DeviceNameError ? e.message : 'Invalid deviceName';
        throw new ConnectorObjectCapError(422, 'INVALID_DEVICE_NAME', msg, 'deviceName');
      }
    }

    let nextShare = connector.share_os_hostname === undefined || connector.share_os_hostname === null ? true : Boolean(connector.share_os_hostname);
    let hasShare = false;
    if (input.shareOsHostname !== undefined) {
      if (typeof input.shareOsHostname !== 'boolean') {
        throw new ConnectorObjectCapError(422, 'INVALID_DEVICE_NAME', 'shareOsHostname must be a boolean', 'shareOsHostname');
      }
      hasShare = true;
      nextShare = input.shareOsHostname;
    }

    if (!hasDeviceName && !hasShare) {
      throw new ConnectorObjectCapError(422, 'INVALID_DEVICE_NAME', 'Provide deviceName or shareOsHostname');
    }

    const updated = await client.query(
      `UPDATE principals
          SET device_name = $2,
              share_os_hostname = $3,
              updated_at = NOW()
        WHERE id = $1
        RETURNING device_name, share_os_hostname`,
      [connector.id, nextDeviceName, nextShare],
    );
    await auditService.record({
      action: 'connector.device.edit',
      actor: input.actor,
      resourceType: 'principal',
      resourceId: String(connector.id),
      metadata: {
        accountPrincipalId: input.accountPrincipalId,
        hasDeviceName: nextDeviceName !== null,
        shareOsHostname: nextShare,
      },
    }, client);
    return {
      connectorId: String(connector.id),
      deviceName: updated.rows[0].device_name ? String(updated.rows[0].device_name) : null,
      shareOsHostname: Boolean(updated.rows[0].share_os_hostname),
    };
  }

  async updateAlertSettings(
    client: PoolClient,
    input: {
      connectorId: string;
      accountPrincipalId: string;
      staleAlertMuted?: unknown;
      actor: AuditActor;
    },
  ): Promise<{ connectorId: string; staleAlertMuted: boolean }> {
    const connRes = await client.query(
      `SELECT id, kind, parent_principal_id, status, legacy_identity, bound_task_id, stale_alert_muted
         FROM principals
        WHERE id = $1
          FOR UPDATE`,
      [input.connectorId.toLowerCase()],
    );
    const connector = connRes.rows[0];
    if (
      !connector ||
      connector.kind !== 'service' ||
      connector.legacy_identity ||
      connector.bound_task_id ||
      String(connector.parent_principal_id ?? '').toLowerCase() !== input.accountPrincipalId.toLowerCase()
    ) {
      throw new ConnectorObjectCapError(404, 'CONNECTOR_NOT_FOUND', 'Connector was not found under this Account');
    }
    if (connector.status !== 'active') {
      throw new ConnectorObjectCapError(409, 'CONNECTOR_NOT_ACTIVE', 'Alert settings can only be changed on an active Connector');
    }
    if (typeof input.staleAlertMuted !== 'boolean') {
      throw new ConnectorObjectCapError(422, 'INVALID_ALERT_SETTINGS', 'staleAlertMuted must be a boolean', 'staleAlertMuted');
    }

    const updated = await client.query(
      `UPDATE principals
          SET stale_alert_muted = $2,
              updated_at = NOW()
        WHERE id = $1
        RETURNING stale_alert_muted`,
      [connector.id, input.staleAlertMuted],
    );
    await auditService.record({
      action: 'connector.alerts.edit',
      actor: input.actor,
      resourceType: 'principal',
      resourceId: String(connector.id),
      metadata: {
        accountPrincipalId: input.accountPrincipalId,
        staleAlertMuted: Boolean(updated.rows[0].stale_alert_muted),
      },
    }, client);
    return {
      connectorId: String(connector.id),
      staleAlertMuted: Boolean(updated.rows[0].stale_alert_muted),
    };
  }
}

export const ownConnectorsService = new OwnConnectorsService();
