import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import {
  credentialKeysetConfigured,
  decryptCredentialSecret,
  encryptCredentialSecret,
  sha256Hex,
} from '../utils/credentialCrypto';
import {
  deliverOutboundWithSsrfPolicy,
  OutboundSsrfError,
  validateOutboundUrlFormat,
  type OutboundDeliveryRequest,
  type OutboundDeliveryResult,
} from '../utils/outboundHttp';
import { stripTrailingSlashes } from '../utils/pathNormalization';
import { ConflictFault, NotFoundFault, RequestFaultError } from '../utils/httpErrors';
import { logCaughtFailure, logCaughtWarning } from '../utils/secretSafeLog';
import { auditService, type AuditActor } from './AuditService';
import { taskHistoryService, type TaskActor } from './TaskHistoryService';
import { taskManagerDB } from './TaskManagerDB';
import type { AuthorizedProjectTarget } from '../middleware/sharedAuthorization';
import type { CreationTransaction } from '../db/creationTransaction';

export const FORGE_KINDS = ['github', 'forgejo', 'gitea'] as const;
export type ForgeKind = (typeof FORGE_KINDS)[number];

export const FORGE_ALERT_KINDS = ['dependabot', 'code_scanning', 'secret_scanning'] as const;
export type ForgeAlertKind = (typeof FORGE_ALERT_KINDS)[number];

export const FORGE_ALERT_UPSTREAM_STATES = ['open', 'fixed', 'dismissed', 'resolved', 'auto_dismissed'] as const;
export type ForgeAlertUpstreamState = (typeof FORGE_ALERT_UPSTREAM_STATES)[number];

export const FORGE_ALERT_SEVERITIES = ['critical', 'high', 'medium', 'low', 'warning', 'note', 'info', 'unknown'] as const;
export type ForgeAlertSeverity = (typeof FORGE_ALERT_SEVERITIES)[number];

export const FORGE_ALERT_MIN_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type ForgeAlertMinSeverity = (typeof FORGE_ALERT_MIN_SEVERITIES)[number];

export type ForgeTaskPriority = 'low' | 'normal' | 'high' | 'urgent';

export type OutboundDeliverFn = (req: OutboundDeliveryRequest) => Promise<OutboundDeliveryResult>;

export interface ForgeAlertSourceView {
  id: string;
  forge: ForgeKind;
  owner: string;
  repo: string;
  apiBaseUrl: string;
  projectId: string | null;
  accountOwnerPrincipalId: string | null;
  alertKinds: ForgeAlertKind[];
  minSeverity: ForgeAlertMinSeverity;
  pollEnabled: boolean;
  pollIntervalSeconds: number;
  hasToken: boolean;
  tokenFingerprintPrefix: string | null;
  tokenReadOnlyAttested: boolean;
  tokenScopeLabel: string | null;
  webhookEnabled: boolean;
  hasWebhookSecret: boolean;
  lastPolledAt: string | null;
  lastPollStatus: 'ok' | 'partial' | 'error' | null;
  lastPollErrorCode: string | null;
  lastWebhookAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ForgeSecurityAlertView {
  id: string;
  sourceId: string;
  forge: string;
  owner: string;
  repo: string;
  alertKind: ForgeAlertKind;
  alertId: string;
  upstreamState: ForgeAlertUpstreamState;
  severity: ForgeAlertSeverity;
  mappedPriority: ForgeTaskPriority;
  secretType: string | null;
  title: string;
  htmlUrl: string | null;
  metadata: Record<string, unknown>;
  taskId: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  lastEventSource: 'poll' | 'webhook';
  updatedAt: string;
}

export interface NormalizedForgeAlert {
  alertKind: ForgeAlertKind;
  alertId: string;
  upstreamState: ForgeAlertUpstreamState;
  severity: ForgeAlertSeverity;
  secretType: string | null;
  title: string;
  summary: string;
  htmlUrl: string | null;
  metadata: Record<string, unknown>;
}

export interface CreateForgeAlertSourceInput {
  forge?: ForgeKind;
  owner: string;
  repo: string;
  apiBaseUrl?: string;
  projectId?: string | null;
  accountOwnerPrincipalId?: string | null;
  alertKinds?: ForgeAlertKind[];
  minSeverity?: ForgeAlertMinSeverity;
  pollEnabled?: boolean;
  pollIntervalSeconds?: number;
  token?: string | null;
  tokenReadOnlyAttested?: boolean;
  tokenScopeLabel?: string | null;
  webhookEnabled?: boolean;
  webhookSecret?: string | null;
}

export interface UpdateForgeAlertSourceInput {
  apiBaseUrl?: string;
  projectId?: string | null;
  accountOwnerPrincipalId?: string | null;
  alertKinds?: ForgeAlertKind[];
  minSeverity?: ForgeAlertMinSeverity;
  pollEnabled?: boolean;
  pollIntervalSeconds?: number;
  token?: string | null;
  tokenReadOnlyAttested?: boolean;
  tokenScopeLabel?: string | null;
  clearToken?: boolean;
  webhookEnabled?: boolean;
  webhookSecret?: string | null;
  clearWebhookSecret?: boolean;
}

export interface AlertIngestResult {
  alert: ForgeSecurityAlertView | null;
  action: 'created' | 'updated' | 'reopened' | 'closed' | 'ignored_closed_new' | 'ignored_below_threshold';
  taskId: string | null;
}

export interface PollSourceResult {
  sourceId: string;
  status: 'ok' | 'partial' | 'error';
  errorCode: string | null;
  fetchedCount: number;
  createdTasks: number;
  reopenedTasks: number;
  closedTasks: number;
  deduplicatedCount: number;
  filteredBelowThresholdCount?: number;
}

const SLUG_RE = /^[A-Za-z0-9._-]{1,100}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENSITIVE_KEY_RE = /(secret|token|password|credential|private_key|raw_value|authorization|api_key)/i;
const PROHIBITED_WRITE_SCOPE_RE = /(?:^|[\s,;])(repo|public_repo|delete_repo|workflow|security_events:write|contents:write|(?:admin|write):[A-Za-z0-9_:-]+)(?:$|[\s,;])/i;
const PRIORITY_RANK: Record<ForgeTaskPriority, number> = {
  low: 1,
  normal: 2,
  high: 3,
  urgent: 4,
};
const MIN_SEVERITY_RANK: Record<ForgeAlertMinSeverity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};
const ALERT_SEVERITY_RANK: Record<ForgeAlertSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  warning: 2,
  low: 1,
  note: 1,
  info: 1,
  unknown: 0,
};
const MAX_POLL_PAGES_PER_KIND = 10;
const POLL_PER_PAGE = 100;

export type NextPaginationLinkResult =
  | { status: 'none' }
  | { status: 'ok'; url: string }
  | { status: 'invalid' };

function safeDecodeLower(segment: string): string {
  try {
    return decodeURIComponent(segment).toLowerCase();
  } catch {
    return segment.toLowerCase();
  }
}

/**
 * Parse RFC 8288 `Link` header for `rel="next"` and strictly validate that the target URL
 * stays on the same `apiBaseUrl` origin/prefix, carries no embedded credentials, and targets
 * only the source repository's matching alert endpoint (`/repos/<owner>/<repo>/<segment>`
 * or GitHub's `/repositories/<id>/<segment>`).
 */
export function resolveNextPaginationLink(
  linkHeader: string | undefined,
  baseUrl: string,
  owner: string,
  repo: string,
  endpointSegment: string,
): NextPaginationLinkResult {
  if (typeof linkHeader !== 'string' || !linkHeader.trim()) {
    return { status: 'none' };
  }

  let baseParsed: URL;
  try {
    baseParsed = new URL(baseUrl);
  } catch {
    return { status: 'invalid' };
  }
  const basePath = baseParsed.pathname.replace(/\/+$/, '');
  const escapedEndpoint = endpointSegment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reposMatchRe = new RegExp(`^/repos/([^/]+)/([^/]+)/${escapedEndpoint}$`);
  const repoIdMatchRe = new RegExp(`^/repositories/\\d+/${escapedEndpoint}$`);

  const linkEntryRe = /<([^>\r\n]+)>\s*((?:;\s*[^,<\r\n]+)*)/g;
  let match: RegExpExecArray | null;
  while ((match = linkEntryRe.exec(linkHeader)) !== null) {
    const rawTarget = match[1].trim();
    const params = match[2] ?? '';
    const relMatch = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;,"']+))/i.exec(params);
    if (!relMatch) continue;
    const relTokens = (relMatch[1] ?? relMatch[2] ?? relMatch[3] ?? '')
      .trim()
      .split(/\s+/)
      .map((t) => t.toLowerCase());
    if (!relTokens.includes('next')) continue;

    let nextParsed: URL;
    try {
      nextParsed = new URL(rawTarget);
    } catch {
      return { status: 'invalid' };
    }
    if (nextParsed.username || nextParsed.password) {
      return { status: 'invalid' };
    }
    if (nextParsed.origin !== baseParsed.origin) {
      return { status: 'invalid' };
    }
    if (basePath && !nextParsed.pathname.startsWith(`${basePath}/`)) {
      return { status: 'invalid' };
    }
    const relPath = basePath ? nextParsed.pathname.slice(basePath.length) : nextParsed.pathname;
    const byName = reposMatchRe.exec(relPath);
    const validByName = Boolean(
      byName
      && safeDecodeLower(byName[1]) === owner.toLowerCase()
      && safeDecodeLower(byName[2]) === repo.toLowerCase(),
    );
    const validById = repoIdMatchRe.test(relPath);
    if (!validByName && !validById) {
      return { status: 'invalid' };
    }
    return { status: 'ok', url: nextParsed.toString() };
  }

  return { status: 'none' };
}

const SYSTEM_INTAKE_REVIEWER_ACTOR: TaskActor = {
  role: 'reviewer',
  authMethod: 'system',
  principalId: null,
  handle: 'forge-security-alert-intake',
};

function allowHttpTransportInEnv(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.FORGE_ALERT_ALLOW_HTTP_NON_PROD !== 'false';
}

export function mapForgeAlertToPriority(
  alertKind: ForgeAlertKind,
  severity: ForgeAlertSeverity,
): ForgeTaskPriority {
  if (alertKind === 'secret_scanning') return 'high';
  if (severity === 'critical' || severity === 'high') return 'high';
  if (severity === 'medium' || severity === 'warning') return 'normal';
  if (severity === 'low' || severity === 'note' || severity === 'info') return 'low';
  return 'normal';
}

export function isClosedUpstreamState(state: ForgeAlertUpstreamState): boolean {
  return state !== 'open';
}

function normalizeSlug(raw: unknown, field: string): string {
  if (typeof raw !== 'string') {
    throw new RequestFaultError(400, 'INVALID_FORGE_SOURCE', `${field} must be a non-empty string`);
  }
  const trimmed = raw.trim();
  if (!SLUG_RE.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new RequestFaultError(400, 'INVALID_FORGE_SOURCE', `${field} contains invalid characters`);
  }
  return trimmed.toLowerCase();
}

function normalizeForgeKind(raw: unknown): ForgeKind {
  const value = raw === undefined ? 'github' : raw;
  if (typeof value !== 'string' || !FORGE_KINDS.includes(value as ForgeKind)) {
    throw new RequestFaultError(400, 'INVALID_FORGE_SOURCE', `forge must be one of: ${FORGE_KINDS.join(', ')}`);
  }
  return value as ForgeKind;
}

function normalizeAlertKinds(raw: unknown): ForgeAlertKind[] {
  const input = raw === undefined ? [...FORGE_ALERT_KINDS] : raw;
  if (!Array.isArray(input) || input.length === 0) {
    throw new RequestFaultError(400, 'INVALID_FORGE_SOURCE', 'alertKinds must be a non-empty array');
  }
  const out: ForgeAlertKind[] = [];
  for (const item of input) {
    if (typeof item !== 'string' || !FORGE_ALERT_KINDS.includes(item as ForgeAlertKind)) {
      throw new RequestFaultError(
        400,
        'INVALID_FORGE_SOURCE',
        `alertKinds entries must be one of: ${FORGE_ALERT_KINDS.join(', ')}`,
      );
    }
    if (!out.includes(item as ForgeAlertKind)) out.push(item as ForgeAlertKind);
  }
  return out;
}

export function normalizeMinSeverity(raw: unknown): ForgeAlertMinSeverity {
  const value = raw === undefined || raw === null ? 'high' : raw;
  if (typeof value !== 'string' || !FORGE_ALERT_MIN_SEVERITIES.includes(value as ForgeAlertMinSeverity)) {
    throw new RequestFaultError(
      400,
      'INVALID_FORGE_SOURCE',
      `minSeverity must be one of: ${FORGE_ALERT_MIN_SEVERITIES.join(', ')}`,
    );
  }
  return value as ForgeAlertMinSeverity;
}

function normalizeMinSeveritySafe(raw: unknown): ForgeAlertMinSeverity {
  if (typeof raw === 'string' && FORGE_ALERT_MIN_SEVERITIES.includes(raw as ForgeAlertMinSeverity)) {
    return raw as ForgeAlertMinSeverity;
  }
  return 'high';
}

export function alertMeetsMinSeverity(
  alertKind: ForgeAlertKind,
  severity: ForgeAlertSeverity,
  minSeverity: ForgeAlertMinSeverity = 'high',
): boolean {
  // Secret scanning findings must never be suppressed by severity thresholds.
  if (alertKind === 'secret_scanning') return true;
  const severityRank = ALERT_SEVERITY_RANK[severity] ?? 0;
  const minRank = MIN_SEVERITY_RANK[minSeverity] ?? MIN_SEVERITY_RANK.high;
  return severityRank >= minRank;
}

function normalizeApiBaseUrl(raw: unknown): string {
  const candidate = raw === undefined ? 'https://api.github.com' : raw;
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    throw new RequestFaultError(400, 'INVALID_FORGE_SOURCE', 'apiBaseUrl must be an http(s) URL');
  }
  const trimmed = stripTrailingSlashes(candidate.trim());
  try {
    validateOutboundUrlFormat(trimmed, { allowHttpInNonProd: allowHttpTransportInEnv() });
  } catch (err) {
    if (err instanceof OutboundSsrfError) throw new RequestFaultError(422, err.code, err.message);
    throw new RequestFaultError(400, 'INVALID_FORGE_SOURCE', 'apiBaseUrl is not a valid URL');
  }
  return trimmed;
}

function normalizeSafeHtmlUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2000) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function validateReadOnlyAlertToken(
  token: string,
  options: { readOnlyAttested?: boolean; scopeLabel?: string | null; env?: NodeJS.ProcessEnv },
): { fingerprint: string; scopeLabel: string | null } {
  const trimmed = token.trim();
  if (trimmed.length < 8 || /\s/.test(trimmed)) {
    throw new RequestFaultError(400, 'INVALID_ALERT_TOKEN', 'token must be a non-empty credential without whitespace');
  }
  if (options.readOnlyAttested !== true) {
    throw new RequestFaultError(
      400,
      'READ_ONLY_TOKEN_ATTESTATION_REQUIRED',
      'tokenReadOnlyAttested must be true: Forge alert intake accepts only dedicated read-only tokens',
    );
  }
  const scopeLabel = typeof options.scopeLabel === 'string' && options.scopeLabel.trim().length > 0
    ? options.scopeLabel.trim().slice(0, 300)
    : null;
  if (scopeLabel && PROHIBITED_WRITE_SCOPE_RE.test(scopeLabel)) {
    throw new RequestFaultError(
      400,
      'WRITE_SCOPE_TOKEN_REFUSED',
      'Alert intake tokens must not carry write/admin/repo scopes; provision a dedicated read-only alerts token',
    );
  }
  const env = options.env ?? process.env;
  const fp = sha256Hex(trimmed);
  for (const envName of ['GITHUB_TOKEN', 'GH_TOKEN', 'GITEA_TOKEN', 'FORGE_WRITE_TOKEN']) {
    const candidate = env[envName]?.trim();
    if (candidate && sha256Hex(candidate) === fp) {
      throw new RequestFaultError(
        400,
        'SHARED_WRITE_TOKEN_REFUSED',
        'Alert intake must use a dedicated least-privilege read-only token, not an existing environment write token',
      );
    }
  }
  return { fingerprint: fp, scopeLabel };
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return undefined;
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > 500 ? `${value.slice(0, 497)}...` : value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeJsonValue(item, depth + 1)).filter((v) => v !== undefined);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key !== 'secretType' && key !== 'secretTypeDisplayName' && SENSITIVE_KEY_RE.test(key)) continue;
      const sanitized = sanitizeJsonValue(entry, depth + 1);
      if (sanitized !== undefined) out[key] = sanitized;
    }
    return out;
  }
  return undefined;
}

function normalizeSeverity(raw: unknown): ForgeAlertSeverity {
  if (typeof raw !== 'string') return 'unknown';
  const lower = raw.trim().toLowerCase();
  if (FORGE_ALERT_SEVERITIES.includes(lower as ForgeAlertSeverity)) return lower as ForgeAlertSeverity;
  if (lower === 'moderate') return 'medium';
  if (lower === 'error') return 'high';
  return 'unknown';
}

function normalizeUpstreamState(raw: unknown): ForgeAlertUpstreamState {
  if (typeof raw !== 'string') return 'open';
  const lower = raw.trim().toLowerCase();
  if (FORGE_ALERT_UPSTREAM_STATES.includes(lower as ForgeAlertUpstreamState)) return lower as ForgeAlertUpstreamState;
  if (lower === 'closed') return 'resolved';
  return 'open';
}

export function normalizeDependabotAlert(raw: Record<string, unknown>): NormalizedForgeAlert | null {
  const num = raw.number ?? raw.id;
  if (num === undefined || num === null || String(num).trim() === '') return null;
  const alertId = String(num).trim();
  const advisory = (raw.security_advisory && typeof raw.security_advisory === 'object'
    ? raw.security_advisory : {}) as Record<string, unknown>;
  const dep = (raw.dependency && typeof raw.dependency === 'object'
    ? raw.dependency : {}) as Record<string, unknown>;
  const pkg = (dep.package && typeof dep.package === 'object'
    ? dep.package : {}) as Record<string, unknown>;
  const vuln = (raw.security_vulnerability && typeof raw.security_vulnerability === 'object'
    ? raw.security_vulnerability : {}) as Record<string, unknown>;

  const severity = normalizeSeverity(advisory.severity ?? vuln.severity ?? raw.severity);
  const pkgName = typeof pkg.name === 'string' ? pkg.name : null;
  const ecosystem = typeof pkg.ecosystem === 'string' ? pkg.ecosystem : null;
  const advisorySummary = typeof advisory.summary === 'string' ? advisory.summary : null;
  const ghsaId = typeof advisory.ghsa_id === 'string' ? advisory.ghsa_id : null;
  const cveId = typeof advisory.cve_id === 'string' ? advisory.cve_id : null;
  const upstreamState = normalizeUpstreamState(raw.state);
  const title = advisorySummary
    ? `[Dependabot] ${pkgName ? `${pkgName}: ` : ''}${advisorySummary}`.slice(0, 240)
    : `[Dependabot] Alert #${alertId}${pkgName ? ` (${pkgName})` : ''}`;

  const metadata = sanitizeJsonValue({
    ghsaId,
    cveId,
    packageName: pkgName,
    ecosystem,
    manifestPath: typeof dep.manifest_path === 'string' ? dep.manifest_path : null,
    dismissedReason: typeof raw.dismissed_reason === 'string' ? raw.dismissed_reason : null,
    fixedIn: typeof (vuln.first_patched_version as Record<string, unknown> | undefined)?.identifier === 'string'
      ? (vuln.first_patched_version as Record<string, unknown>).identifier : null,
  }) as Record<string, unknown>;

  const summary = [
    `Dependabot alert #${alertId} (${severity})`,
    pkgName ? `Package: ${pkgName}${ecosystem ? ` (${ecosystem})` : ''}` : null,
    ghsaId ? `Advisory: ${ghsaId}` : null,
    cveId ? `CVE: ${cveId}` : null,
    advisorySummary ?? null,
  ].filter(Boolean).join('\n');

  return {
    alertKind: 'dependabot',
    alertId,
    upstreamState,
    severity,
    secretType: null,
    title,
    summary,
    htmlUrl: normalizeSafeHtmlUrl(raw.html_url),
    metadata,
  };
}

export function normalizeCodeScanningAlert(raw: Record<string, unknown>): NormalizedForgeAlert | null {
  const num = raw.number ?? raw.id;
  if (num === undefined || num === null || String(num).trim() === '') return null;
  const alertId = String(num).trim();
  const rule = (raw.rule && typeof raw.rule === 'object' ? raw.rule : {}) as Record<string, unknown>;
  const tool = (raw.tool && typeof raw.tool === 'object' ? raw.tool : {}) as Record<string, unknown>;
  const mostRecent = (raw.most_recent_instance && typeof raw.most_recent_instance === 'object'
    ? raw.most_recent_instance : {}) as Record<string, unknown>;
  const loc = (mostRecent.location && typeof mostRecent.location === 'object'
    ? mostRecent.location : {}) as Record<string, unknown>;

  const severity = normalizeSeverity(rule.security_severity_level ?? rule.severity ?? raw.severity);
  const ruleId = typeof rule.id === 'string' ? rule.id : null;
  const ruleDesc = typeof rule.description === 'string'
    ? rule.description : (typeof rule.name === 'string' ? rule.name : null);
  const toolName = typeof tool.name === 'string' ? tool.name : 'CodeQL';
  const upstreamState = normalizeUpstreamState(raw.state);
  const title = `[${toolName}] ${ruleDesc || ruleId || `Code scanning alert #${alertId}`}`.slice(0, 240);

  const metadata = sanitizeJsonValue({
    toolName,
    ruleId,
    ruleName: typeof rule.name === 'string' ? rule.name : null,
    path: typeof loc.path === 'string' ? loc.path : null,
    startLine: typeof loc.start_line === 'number' ? loc.start_line : null,
    dismissedReason: typeof raw.dismissed_reason === 'string' ? raw.dismissed_reason : null,
  }) as Record<string, unknown>;

  const summary = [
    `Code scanning alert #${alertId} (${severity}) via ${toolName}`,
    ruleId ? `Rule: ${ruleId}` : null,
    ruleDesc ? `Description: ${ruleDesc}` : null,
    typeof loc.path === 'string'
      ? `Location: ${loc.path}${typeof loc.start_line === 'number' ? `:${loc.start_line}` : ''}` : null,
  ].filter(Boolean).join('\n');

  return {
    alertKind: 'code_scanning',
    alertId,
    upstreamState,
    severity,
    secretType: null,
    title,
    summary,
    htmlUrl: normalizeSafeHtmlUrl(raw.html_url),
    metadata,
  };
}

export function normalizeSecretScanningAlert(raw: Record<string, unknown>): NormalizedForgeAlert | null {
  const num = raw.number ?? raw.id;
  if (num === undefined || num === null || String(num).trim() === '') return null;
  const alertId = String(num).trim();
  const secretType = typeof raw.secret_type === 'string' && raw.secret_type.trim().length > 0
    ? raw.secret_type.trim().slice(0, 160) : 'detected_secret';
  const displayName = typeof raw.secret_type_display_name === 'string' && raw.secret_type_display_name.trim().length > 0
    ? raw.secret_type_display_name.trim().slice(0, 160) : secretType;
  const upstreamState = normalizeUpstreamState(
    raw.state === 'resolved' && typeof raw.resolution === 'string' && raw.resolution === 'false_positive'
      ? 'dismissed' : raw.state,
  );
  const title = `[Secret Scanning] Exposed ${displayName} (#${alertId})`.slice(0, 240);

  // Never copy raw `secret` or matched credential payloads into metadata or task descriptions.
  const metadata = sanitizeJsonValue({
    secretType,
    secretTypeDisplayName: displayName,
    validity: typeof raw.validity === 'string' ? raw.validity : null,
    resolution: typeof raw.resolution === 'string' ? raw.resolution : null,
    pushProtectionBypassed: typeof raw.push_protection_bypassed === 'boolean' ? raw.push_protection_bypassed : null,
  }) as Record<string, unknown>;

  const summary = [
    `Secret scanning alert #${alertId} (severity: high)`,
    `Secret type: ${displayName} (${secretType})`,
    typeof raw.validity === 'string' ? `Validity: ${raw.validity}` : null,
    'Raw secret material is omitted from RelayHall storage and tasks. Rotate/revoke upstream and confirm resolution.',
  ].filter(Boolean).join('\n');

  return {
    alertKind: 'secret_scanning',
    alertId,
    upstreamState,
    severity: 'high',
    secretType,
    title,
    summary,
    htmlUrl: normalizeSafeHtmlUrl(raw.html_url),
    metadata,
  };
}

export function verifyGithubWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (typeof signatureHeader !== 'string' || !Buffer.isBuffer(rawBody) || !secret) return false;
  const match = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader.trim());
  if (!match) return false;
  const actual = Buffer.from(match[1], 'hex');
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function overrideStateFromWebhookAction(
  alertRaw: Record<string, unknown>,
  action: string,
): Record<string, unknown> {
  if (alertRaw.state !== undefined) return alertRaw;
  if (action === 'created' || action === 'reopened') return { ...alertRaw, state: 'open' };
  if (action === 'fixed') return { ...alertRaw, state: 'fixed' };
  if (action === 'dismissed') return { ...alertRaw, state: 'dismissed' };
  if (action === 'resolved') return { ...alertRaw, state: 'resolved' };
  if (action === 'auto_dismissed') return { ...alertRaw, state: 'auto_dismissed' };
  return alertRaw;
}

export function parseWebhookEventPayload(
  eventHeader: string | undefined,
  payload: Record<string, unknown>,
):
  | { kind: 'ping' }
  | { kind: 'ignored'; event: string }
  | { kind: 'alert'; alert: NormalizedForgeAlert; repositoryFullName: string | null } {
  const event = (eventHeader ?? '').trim().toLowerCase();
  if (event === 'ping') return { kind: 'ping' };

  const repoObj = (payload.repository && typeof payload.repository === 'object'
    ? payload.repository : null) as Record<string, unknown> | null;
  const repositoryFullName = repoObj && typeof repoObj.full_name === 'string'
    ? repoObj.full_name.trim().toLowerCase() : null;
  const alertRaw = (payload.alert && typeof payload.alert === 'object'
    ? payload.alert : null) as Record<string, unknown> | null;
  const action = typeof payload.action === 'string' ? payload.action.trim().toLowerCase() : '';

  if (event === 'dependabot_alert' && alertRaw) {
    const normalized = normalizeDependabotAlert(overrideStateFromWebhookAction(alertRaw, action));
    if (normalized) return { kind: 'alert', alert: normalized, repositoryFullName };
  }
  if (event === 'code_scanning_alert' && alertRaw) {
    const normalized = normalizeCodeScanningAlert(overrideStateFromWebhookAction(alertRaw, action));
    if (normalized) return { kind: 'alert', alert: normalized, repositoryFullName };
  }
  if (event === 'secret_scanning_alert' && alertRaw) {
    const normalized = normalizeSecretScanningAlert(overrideStateFromWebhookAction(alertRaw, action));
    if (normalized) return { kind: 'alert', alert: normalized, repositoryFullName };
  }
  return { kind: 'ignored', event: event || 'unknown' };
}

function mapSourceRow(row: Record<string, unknown>): ForgeAlertSourceView {
  const fp = typeof row.token_fingerprint === 'string' ? row.token_fingerprint : null;
  return {
    id: String(row.id),
    forge: row.forge as ForgeKind,
    owner: String(row.owner),
    repo: String(row.repo),
    apiBaseUrl: String(row.api_base_url),
    projectId: row.project_id ? String(row.project_id) : null,
    accountOwnerPrincipalId: row.account_owner_principal_id ? String(row.account_owner_principal_id) : null,
    alertKinds: Array.isArray(row.alert_kinds) ? (row.alert_kinds as ForgeAlertKind[]) : ['dependabot', 'code_scanning', 'secret_scanning'],
    minSeverity: normalizeMinSeveritySafe(row.min_severity),
    pollEnabled: Boolean(row.poll_enabled),
    pollIntervalSeconds: Number(row.poll_interval_seconds),
    hasToken: Boolean(row.token_ciphertext),
    tokenFingerprintPrefix: fp ? fp.slice(0, 8) : null,
    tokenReadOnlyAttested: Boolean(row.token_read_only_attested),
    tokenScopeLabel: row.token_scope_label ? String(row.token_scope_label) : null,
    webhookEnabled: Boolean(row.webhook_enabled),
    hasWebhookSecret: Boolean(row.webhook_secret_ciphertext),
    lastPolledAt: row.last_polled_at ? new Date(String(row.last_polled_at)).toISOString() : null,
    lastPollStatus: (row.last_poll_status as 'ok' | 'partial' | 'error' | null) ?? null,
    lastPollErrorCode: row.last_poll_error_code ? String(row.last_poll_error_code) : null,
    lastWebhookAt: row.last_webhook_at ? new Date(String(row.last_webhook_at)).toISOString() : null,
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

function mapAlertRow(row: Record<string, unknown>): ForgeSecurityAlertView {
  return {
    id: String(row.id),
    sourceId: String(row.source_id),
    forge: String(row.forge),
    owner: String(row.owner),
    repo: String(row.repo),
    alertKind: row.alert_kind as ForgeAlertKind,
    alertId: String(row.alert_id),
    upstreamState: row.upstream_state as ForgeAlertUpstreamState,
    severity: row.severity as ForgeAlertSeverity,
    mappedPriority: row.mapped_priority as ForgeTaskPriority,
    secretType: row.secret_type ? String(row.secret_type) : null,
    title: String(row.title),
    htmlUrl: row.html_url ? String(row.html_url) : null,
    metadata: (row.metadata && typeof row.metadata === 'object' ? row.metadata : {}) as Record<string, unknown>,
    taskId: row.task_id ? String(row.task_id) : null,
    firstSeenAt: new Date(String(row.first_seen_at)).toISOString(),
    lastSeenAt: new Date(String(row.last_seen_at)).toISOString(),
    resolvedAt: row.resolved_at ? new Date(String(row.resolved_at)).toISOString() : null,
    lastEventSource: row.last_event_source as 'poll' | 'webhook',
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

function parseUuidOrThrow(raw: string, label: string): string {
  if (!UUID_RE.test(raw)) {
    throw new RequestFaultError(400, 'INVALID_UUID', `${label} must be a UUID`);
  }
  return raw.toLowerCase();
}

export class ForgeSecurityAlertService {
  private buildProjectTargetForSource(expectedProjectId: string | null): AuthorizedProjectTarget {
    return async (identifier, queryable) => {
      if (!expectedProjectId) return null;
      if (identifier.trim().toLowerCase() !== expectedProjectId.toLowerCase()) return null;
      const res = await queryable.query('SELECT id FROM projects WHERE id = $1', [expectedProjectId]);
      return res.rows[0]?.id ? String(res.rows[0].id) : null;
    };
  }

  private async validateTargetProjectAndOwner(
    client: PoolClient,
    projectId: string | null,
    accountOwnerPrincipalId: string | null,
  ): Promise<void> {
    if (projectId) {
      const pRes = await client.query(
        'SELECT id, status, owner_principal_id FROM projects WHERE id = $1',
        [projectId],
      );
      if (pRes.rows.length === 0) {
        throw new RequestFaultError(404, 'PROJECT_NOT_FOUND', 'Target project does not exist');
      }
      if (pRes.rows[0].status === 'archived') {
        throw new RequestFaultError(409, 'PROJECT_ARCHIVED', 'Target project is archived');
      }
      if (!pRes.rows[0].owner_principal_id && !accountOwnerPrincipalId) {
        throw new RequestFaultError(
          422,
          'TASK_EFFECTIVE_OWNER_REQUIRED',
          'Target project has no owner; supply accountOwnerPrincipalId or choose a project with an owner',
        );
      }
    }
    if (accountOwnerPrincipalId) {
      const ownerRes = await client.query(
        'SELECT id, kind, status, parent_principal_id, legacy_identity FROM principals WHERE id = $1',
        [accountOwnerPrincipalId],
      );
      const row = ownerRes.rows[0];
      if (!row || row.status !== 'active' || row.legacy_identity
        || !((row.kind === 'human' && !row.parent_principal_id) || row.kind === 'group')) {
        throw new RequestFaultError(
          422,
          'INVALID_ACCOUNT_OWNER',
          'accountOwnerPrincipalId must name an active Account or active Group',
        );
      }
    }
  }

  private requireKeysetConfigured(): void {
    if (!credentialKeysetConfigured()) {
      throw new RequestFaultError(
        503,
        'CREDENTIAL_KEYSET_UNCONFIGURED',
        'Credential encryption keyset is not configured on this server',
      );
    }
  }

  async createSource(input: CreateForgeAlertSourceInput, actor: AuditActor): Promise<ForgeAlertSourceView> {
    const forge = normalizeForgeKind(input.forge);
    const owner = normalizeSlug(input.owner, 'owner');
    const repo = normalizeSlug(input.repo, 'repo');
    const apiBaseUrl = normalizeApiBaseUrl(input.apiBaseUrl);
    const alertKinds = normalizeAlertKinds(input.alertKinds);
    const minSeverity = normalizeMinSeverity(input.minSeverity);
    const projectId = input.projectId ? parseUuidOrThrow(input.projectId, 'projectId') : null;
    const accountOwnerPrincipalId = input.accountOwnerPrincipalId
      ? parseUuidOrThrow(input.accountOwnerPrincipalId, 'accountOwnerPrincipalId') : null;

    const pollIntervalSeconds = input.pollIntervalSeconds === undefined ? 300 : Number(input.pollIntervalSeconds);
    if (!Number.isInteger(pollIntervalSeconds) || pollIntervalSeconds < 60 || pollIntervalSeconds > 86400) {
      throw new RequestFaultError(400, 'INVALID_FORGE_SOURCE', 'pollIntervalSeconds must be an integer between 60 and 86400');
    }

    const sourceId = uuidv4();
    let tokenCiphertext: string | null = null;
    let tokenKeyId: string | null = null;
    let tokenFingerprint: string | null = null;
    let tokenScopeLabel: string | null = null;
    let tokenReadOnlyAttested = Boolean(input.tokenReadOnlyAttested);

    if (typeof input.token === 'string' && input.token.length > 0) {
      this.requireKeysetConfigured();
      const validated = validateReadOnlyAlertToken(input.token, {
        readOnlyAttested: input.tokenReadOnlyAttested,
        scopeLabel: input.tokenScopeLabel,
      });
      const encrypted = encryptCredentialSecret(input.token.trim(), sourceId);
      tokenCiphertext = encrypted.ciphertext;
      tokenKeyId = encrypted.encryptionKeyId;
      tokenFingerprint = validated.fingerprint;
      tokenScopeLabel = validated.scopeLabel;
      tokenReadOnlyAttested = true;
    }

    const pollEnabled = input.pollEnabled === undefined ? Boolean(tokenCiphertext) : Boolean(input.pollEnabled);
    if (pollEnabled && (!tokenCiphertext || !tokenReadOnlyAttested)) {
      throw new RequestFaultError(
        400,
        'READ_ONLY_TOKEN_REQUIRED',
        'Polling requires a dedicated read-only alert token with tokenReadOnlyAttested=true',
      );
    }

    let webhookCiphertext: string | null = null;
    let webhookKeyId: string | null = null;
    if (typeof input.webhookSecret === 'string' && input.webhookSecret.length > 0) {
      if (input.webhookSecret.trim().length < 16) {
        throw new RequestFaultError(400, 'INVALID_WEBHOOK_SECRET', 'webhookSecret must be at least 16 characters');
      }
      this.requireKeysetConfigured();
      const encryptedWebhook = encryptCredentialSecret(input.webhookSecret.trim(), `${sourceId}:webhook`);
      webhookCiphertext = encryptedWebhook.ciphertext;
      webhookKeyId = encryptedWebhook.encryptionKeyId;
    }

    const webhookEnabled = input.webhookEnabled === undefined ? false : Boolean(input.webhookEnabled);
    if (webhookEnabled && !webhookCiphertext) {
      throw new RequestFaultError(
        400,
        'WEBHOOK_SECRET_REQUIRED',
        'Inbound webhook cannot be enabled without configuring an HMAC-SHA256 webhookSecret',
      );
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await this.validateTargetProjectAndOwner(client, projectId, accountOwnerPrincipalId);
      const inserted = await client.query(
        `INSERT INTO forge_alert_sources (
          id, forge, owner, repo, api_base_url, project_id, account_owner_principal_id,
          alert_kinds, poll_enabled, poll_interval_seconds,
          token_ciphertext, token_key_id, token_fingerprint, token_read_only_attested, token_scope_label,
          webhook_enabled, webhook_secret_ciphertext, webhook_secret_key_id,
          created_by_principal_id, min_severity
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8::jsonb, $9, $10,
          $11, $12, $13, $14, $15,
          $16, $17, $18,
          $19, $20
        ) RETURNING *`,
        [
          sourceId, forge, owner, repo, apiBaseUrl, projectId, accountOwnerPrincipalId,
          JSON.stringify(alertKinds), pollEnabled, pollIntervalSeconds,
          tokenCiphertext, tokenKeyId, tokenFingerprint, tokenReadOnlyAttested, tokenScopeLabel,
          webhookEnabled, webhookCiphertext, webhookKeyId, actor.principalId ?? null, minSeverity,
        ],
      );
      await auditService.record({
        action: 'forge_alert_source.created',
        actor,
        resourceType: 'forge_alert_source',
        resourceId: sourceId,
        metadata: {
          forge, owner, repo, minSeverity, pollEnabled, webhookEnabled,
          hasToken: Boolean(tokenCiphertext), hasWebhookSecret: Boolean(webhookCiphertext),
        },
      }, client);
      await client.query('COMMIT');
      return mapSourceRow(inserted.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if ((err as { code?: unknown })?.code === '23505') {
        throw new ConflictFault(`Alert source already configured for ${forge}:${owner}/${repo}`, 'FORGE_SOURCE_EXISTS');
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async updateSource(
    rawSourceId: string,
    input: UpdateForgeAlertSourceInput,
    actor: AuditActor,
  ): Promise<ForgeAlertSourceView> {
    const sourceId = parseUuidOrThrow(rawSourceId, 'sourceId');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existingRes = await client.query('SELECT * FROM forge_alert_sources WHERE id = $1 FOR UPDATE', [sourceId]);
      if (existingRes.rows.length === 0) {
        throw new NotFoundFault('Forge alert source not found', 'FORGE_SOURCE_NOT_FOUND');
      }
      const current = existingRes.rows[0] as Record<string, unknown>;

      const apiBaseUrl = input.apiBaseUrl !== undefined ? normalizeApiBaseUrl(input.apiBaseUrl) : String(current.api_base_url);
      const projectId = input.projectId !== undefined
        ? (input.projectId ? parseUuidOrThrow(input.projectId, 'projectId') : null)
        : (current.project_id ? String(current.project_id) : null);
      const accountOwnerPrincipalId = input.accountOwnerPrincipalId !== undefined
        ? (input.accountOwnerPrincipalId ? parseUuidOrThrow(input.accountOwnerPrincipalId, 'accountOwnerPrincipalId') : null)
        : (current.account_owner_principal_id ? String(current.account_owner_principal_id) : null);
      await this.validateTargetProjectAndOwner(client, projectId, accountOwnerPrincipalId);

      const alertKinds = input.alertKinds !== undefined
        ? normalizeAlertKinds(input.alertKinds) : (current.alert_kinds as ForgeAlertKind[]);
      const minSeverity = input.minSeverity !== undefined
        ? normalizeMinSeverity(input.minSeverity) : normalizeMinSeveritySafe(current.min_severity);
      const pollIntervalSeconds = input.pollIntervalSeconds !== undefined
        ? Number(input.pollIntervalSeconds) : Number(current.poll_interval_seconds);
      if (!Number.isInteger(pollIntervalSeconds) || pollIntervalSeconds < 60 || pollIntervalSeconds > 86400) {
        throw new RequestFaultError(400, 'INVALID_FORGE_SOURCE', 'pollIntervalSeconds must be an integer between 60 and 86400');
      }

      let tokenCiphertext = current.token_ciphertext ? String(current.token_ciphertext) : null;
      let tokenKeyId = current.token_key_id ? String(current.token_key_id) : null;
      let tokenFingerprint = current.token_fingerprint ? String(current.token_fingerprint) : null;
      let tokenReadOnlyAttested = Boolean(current.token_read_only_attested);
      let tokenScopeLabel = current.token_scope_label ? String(current.token_scope_label) : null;

      if (input.clearToken === true) {
        tokenCiphertext = null;
        tokenKeyId = null;
        tokenFingerprint = null;
        tokenReadOnlyAttested = false;
        tokenScopeLabel = null;
      } else if (typeof input.token === 'string' && input.token.length > 0) {
        this.requireKeysetConfigured();
        const validated = validateReadOnlyAlertToken(input.token, {
          readOnlyAttested: input.tokenReadOnlyAttested,
          scopeLabel: input.tokenScopeLabel ?? tokenScopeLabel,
        });
        const encrypted = encryptCredentialSecret(input.token.trim(), sourceId);
        tokenCiphertext = encrypted.ciphertext;
        tokenKeyId = encrypted.encryptionKeyId;
        tokenFingerprint = validated.fingerprint;
        tokenReadOnlyAttested = true;
        tokenScopeLabel = validated.scopeLabel;
      }

      const pollEnabled = input.pollEnabled !== undefined ? Boolean(input.pollEnabled) : Boolean(current.poll_enabled);
      if (pollEnabled && (!tokenCiphertext || !tokenReadOnlyAttested)) {
        throw new RequestFaultError(
          400,
          'READ_ONLY_TOKEN_REQUIRED',
          'Polling requires a dedicated read-only alert token with tokenReadOnlyAttested=true',
        );
      }

      let webhookCiphertext = current.webhook_secret_ciphertext ? String(current.webhook_secret_ciphertext) : null;
      let webhookKeyId = current.webhook_secret_key_id ? String(current.webhook_secret_key_id) : null;
      if (input.clearWebhookSecret === true) {
        webhookCiphertext = null;
        webhookKeyId = null;
      } else if (typeof input.webhookSecret === 'string' && input.webhookSecret.length > 0) {
        if (input.webhookSecret.trim().length < 16) {
          throw new RequestFaultError(400, 'INVALID_WEBHOOK_SECRET', 'webhookSecret must be at least 16 characters');
        }
        this.requireKeysetConfigured();
        const encryptedWebhook = encryptCredentialSecret(input.webhookSecret.trim(), `${sourceId}:webhook`);
        webhookCiphertext = encryptedWebhook.ciphertext;
        webhookKeyId = encryptedWebhook.encryptionKeyId;
      }

      const webhookEnabled = input.webhookEnabled !== undefined
        ? Boolean(input.webhookEnabled) : Boolean(current.webhook_enabled);
      if (webhookEnabled && !webhookCiphertext) {
        throw new RequestFaultError(
          400,
          'WEBHOOK_SECRET_REQUIRED',
          'Inbound webhook cannot be enabled without configuring an HMAC-SHA256 webhookSecret',
        );
      }

      const updated = await client.query(
        `UPDATE forge_alert_sources
         SET api_base_url = $2, project_id = $3, account_owner_principal_id = $4,
             alert_kinds = $5::jsonb, poll_enabled = $6, poll_interval_seconds = $7,
             token_ciphertext = $8, token_key_id = $9, token_fingerprint = $10,
             token_read_only_attested = $11, token_scope_label = $12,
             webhook_enabled = $13, webhook_secret_ciphertext = $14, webhook_secret_key_id = $15,
             min_severity = $16, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          sourceId, apiBaseUrl, projectId, accountOwnerPrincipalId,
          JSON.stringify(alertKinds), pollEnabled, pollIntervalSeconds,
          tokenCiphertext, tokenKeyId, tokenFingerprint, tokenReadOnlyAttested, tokenScopeLabel,
          webhookEnabled, webhookCiphertext, webhookKeyId, minSeverity,
        ],
      );
      await auditService.record({
        action: 'forge_alert_source.updated',
        actor,
        resourceType: 'forge_alert_source',
        resourceId: sourceId,
        metadata: { minSeverity, pollEnabled, webhookEnabled, hasToken: Boolean(tokenCiphertext), hasWebhookSecret: Boolean(webhookCiphertext) },
      }, client);
      await client.query('COMMIT');
      return mapSourceRow(updated.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async listSources(): Promise<ForgeAlertSourceView[]> {
    const res = await pool.query('SELECT * FROM forge_alert_sources ORDER BY created_at DESC');
    return res.rows.map(mapSourceRow);
  }

  async getSource(rawSourceId: string): Promise<ForgeAlertSourceView> {
    const sourceId = parseUuidOrThrow(rawSourceId, 'sourceId');
    const res = await pool.query('SELECT * FROM forge_alert_sources WHERE id = $1', [sourceId]);
    if (res.rows.length === 0) {
      throw new NotFoundFault('Forge alert source not found', 'FORGE_SOURCE_NOT_FOUND');
    }
    return mapSourceRow(res.rows[0]);
  }

  async deleteSource(rawSourceId: string, actor: AuditActor): Promise<void> {
    const sourceId = parseUuidOrThrow(rawSourceId, 'sourceId');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query('DELETE FROM forge_alert_sources WHERE id = $1 RETURNING id, forge, owner, repo', [sourceId]);
      if (res.rows.length === 0) {
        throw new NotFoundFault('Forge alert source not found', 'FORGE_SOURCE_NOT_FOUND');
      }
      await auditService.record({
        action: 'forge_alert_source.deleted',
        actor,
        resourceType: 'forge_alert_source',
        resourceId: sourceId,
        metadata: { forge: res.rows[0].forge, owner: res.rows[0].owner, repo: res.rows[0].repo },
      }, client);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async listAlerts(filters: {
    sourceId?: string;
    upstreamState?: ForgeAlertUpstreamState;
    alertKind?: ForgeAlertKind;
    limit?: number;
  } = {}): Promise<ForgeSecurityAlertView[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    let idx = 1;
    if (filters.sourceId) {
      clauses.push(`source_id = $${idx++}`);
      params.push(parseUuidOrThrow(filters.sourceId, 'sourceId'));
    }
    if (filters.upstreamState) {
      if (!FORGE_ALERT_UPSTREAM_STATES.includes(filters.upstreamState)) {
        throw new RequestFaultError(400, 'INVALID_ALERT_FILTER', 'Invalid upstreamState filter');
      }
      clauses.push(`upstream_state = $${idx++}`);
      params.push(filters.upstreamState);
    }
    if (filters.alertKind) {
      if (!FORGE_ALERT_KINDS.includes(filters.alertKind)) {
        throw new RequestFaultError(400, 'INVALID_ALERT_FILTER', 'Invalid alertKind filter');
      }
      clauses.push(`alert_kind = $${idx++}`);
      params.push(filters.alertKind);
    }
    const limit = Math.min(Math.max(Number(filters.limit ?? 100), 1), 250);
    params.push(limit);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await pool.query(
      `SELECT * FROM forge_security_alerts ${where} ORDER BY updated_at DESC LIMIT $${idx}`,
      params,
    );
    return res.rows.map(mapAlertRow);
  }

  async ingestNormalizedAlert(
    sourceId: string,
    normalized: NormalizedForgeAlert,
    eventSource: 'poll' | 'webhook',
  ): Promise<AlertIngestResult> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const srcRes = await client.query('SELECT * FROM forge_alert_sources WHERE id = $1', [sourceId]);
      if (srcRes.rows.length === 0) {
        throw new NotFoundFault('Forge alert source not found', 'FORGE_SOURCE_NOT_FOUND');
      }
      const source = srcRes.rows[0] as Record<string, unknown>;
      const forge = String(source.forge);
      const owner = String(source.owner);
      const repo = String(source.repo);
      const projectId = source.project_id ? String(source.project_id) : null;
      const accountOwnerId = source.account_owner_principal_id ? String(source.account_owner_principal_id) : null;

      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
        [`forge_alert:${forge}:${owner}/${repo}`, `${normalized.alertKind}:${normalized.alertId}`],
      );

      const existingRes = await client.query(
        `SELECT * FROM forge_security_alerts
         WHERE forge = $1 AND owner = $2 AND repo = $3 AND alert_kind = $4 AND alert_id = $5
         FOR UPDATE`,
        [forge, owner, repo, normalized.alertKind, normalized.alertId],
      );
      const existing = existingRes.rows[0] as Record<string, unknown> | undefined;
      const mappedPriority = mapForgeAlertToPriority(normalized.alertKind, normalized.severity);
      const closedUpstream = isClosedUpstreamState(normalized.upstreamState);
      const minSeverity = normalizeMinSeveritySafe(source.min_severity);
      const meetsThreshold = alertMeetsMinSeverity(normalized.alertKind, normalized.severity, minSeverity);
      const projectTarget = this.buildProjectTargetForSource(projectId);
      const afterCommitEffects: Array<() => void | Promise<void>> = [];
      const makeTx = (txActor: TaskActor): CreationTransaction => ({
        client,
        actor: txActor,
        afterCommit: (effect) => { afterCommitEffects.push(effect); },
      });

      const creationActor: TaskActor = accountOwnerId
        ? {
            role: 'reviewer',
            authMethod: 'system',
            principalId: accountOwnerId,
            handle: 'forge-security-alert-intake',
            authorization: {
              authenticated: true,
              principalId: accountOwnerId,
              handle: 'forge-security-alert-intake',
              role: 'admin',
              scopes: ['root'],
              delegation: null,
            } as any,
          }
        : SYSTEM_INTAKE_REVIEWER_ACTOR;

      const createLinkedTask = async (): Promise<string> => {
        const created = await taskManagerDB.createTask(
          {
            title: normalized.title,
            description: this.formatTaskDescription(forge, owner, repo, normalized, mappedPriority),
            status: 'todo',
            priority: mappedPriority,
            project: projectId ?? undefined,
            ...(accountOwnerId ? { accountOwnerPrincipalId: accountOwnerId } : {}),
            tags: ['security-alert', forge, `alert:${normalized.alertKind}`, `severity:${normalized.severity}`],
            definitionOfDone: [
              `Upstream ${normalized.alertKind} alert #${normalized.alertId} in ${owner}/${repo} is resolved, fixed, or dismissed`,
              normalized.alertKind === 'secret_scanning'
                ? 'Exposed credential has been revoked/rotated and verified absent'
                : 'Remediation verified and upstream alert closure synced',
            ],
            notes: normalized.htmlUrl ? `Upstream alert: ${normalized.htmlUrl}` : undefined,
            creatorSource: 'webhook_intake',
          } as any,
          creationActor,
          projectTarget,
          makeTx(creationActor),
        );
        return created.id;
      };

      if (!existing) {
        if (closedUpstream) {
          const inserted = await client.query(
            `INSERT INTO forge_security_alerts (
              source_id, forge, owner, repo, alert_kind, alert_id,
              upstream_state, severity, mapped_priority, secret_type, title, html_url,
              metadata, task_id, first_seen_at, last_seen_at, resolved_at, last_event_source, updated_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6,
              $7, $8, $9, $10, $11, $12,
              $13::jsonb, NULL, NOW(), NOW(), NOW(), $14, NOW()
            ) RETURNING *`,
            [
              sourceId, forge, owner, repo, normalized.alertKind, normalized.alertId,
              normalized.upstreamState, normalized.severity, mappedPriority,
              normalized.secretType, normalized.title, normalized.htmlUrl,
              JSON.stringify(normalized.metadata), eventSource,
            ],
          );
          await client.query('COMMIT');
          for (const effect of afterCommitEffects) { try { await effect(); } catch (e) { logCaughtFailure('[ForgeSecurityAlert] post-commit effect failed', e); } }
          return { alert: mapAlertRow(inserted.rows[0]), action: 'ignored_closed_new', taskId: null };
        }

        if (!meetsThreshold) {
          await client.query('COMMIT');
          return { alert: null, action: 'ignored_below_threshold', taskId: null };
        }

        const taskId = await createLinkedTask();
        const inserted = await client.query(
          `INSERT INTO forge_security_alerts (
            source_id, forge, owner, repo, alert_kind, alert_id,
            upstream_state, severity, mapped_priority, secret_type, title, html_url,
            metadata, task_id, first_seen_at, last_seen_at, resolved_at, last_event_source, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10, $11, $12,
            $13::jsonb, $14, NOW(), NOW(), NULL, $15, NOW()
          ) RETURNING *`,
          [
            sourceId, forge, owner, repo, normalized.alertKind, normalized.alertId,
            normalized.upstreamState, normalized.severity, mappedPriority,
            normalized.secretType, normalized.title, normalized.htmlUrl,
            JSON.stringify(normalized.metadata), taskId, eventSource,
          ],
        );
        await client.query('COMMIT');
        for (const effect of afterCommitEffects) { try { await effect(); } catch (e) { logCaughtFailure('[ForgeSecurityAlert] post-commit effect failed', e); } }
        return { alert: mapAlertRow(inserted.rows[0]), action: 'created', taskId };
      }

      let linkedTaskId = existing.task_id ? String(existing.task_id) : null;
      let action: AlertIngestResult['action'] = 'updated';
      let nextResolvedAt: Date | null = existing.resolved_at ? new Date(String(existing.resolved_at)) : null;

      if (closedUpstream) {
        nextResolvedAt = nextResolvedAt ?? new Date();
        if (linkedTaskId) {
          const taskRes = await client.query('SELECT id, status, notes FROM tasks WHERE id = $1 FOR UPDATE', [linkedTaskId]);
          const taskRow = taskRes.rows[0];
          if (taskRow && taskRow.status !== 'completed' && taskRow.status !== 'archived') {
            const closureNote = `Auto-closed via upstream ${forge} ${normalized.alertKind} alert #${normalized.alertId} (${normalized.upstreamState}) at ${new Date().toISOString()}.`;
            const mergedNotes = taskRow.notes ? `${String(taskRow.notes)}\n${closureNote}` : closureNote;
            try {
              await taskManagerDB.updateTask(
                linkedTaskId,
                { status: 'completed', notes: mergedNotes },
                SYSTEM_INTAKE_REVIEWER_ACTOR,
                projectTarget,
                makeTx(SYSTEM_INTAKE_REVIEWER_ACTOR),
              );
            } catch (closeErr) {
              if (closeErr instanceof ConflictFault) {
                await taskHistoryService.recordChange(
                  linkedTaskId,
                  normalized.title,
                  'upstream_alert_resolution',
                  String(existing.upstream_state),
                  normalized.upstreamState,
                  SYSTEM_INTAKE_REVIEWER_ACTOR.handle ?? 'forge-security-alert-intake',
                  null,
                  client,
                );
              } else {
                throw closeErr;
              }
            }
            action = 'closed';
          }
        }
      } else {
        const wasClosed = isClosedUpstreamState(existing.upstream_state as ForgeAlertUpstreamState);
        nextResolvedAt = null;
        if (!linkedTaskId) {
          if (meetsThreshold) {
            linkedTaskId = await createLinkedTask();
            action = wasClosed ? 'reopened' : 'created';
          }
        } else {
          const taskRes = await client.query('SELECT id, status, priority, notes FROM tasks WHERE id = $1 FOR UPDATE', [linkedTaskId]);
          const taskRow = taskRes.rows[0];
          if (!taskRow) {
            linkedTaskId = await createLinkedTask();
            action = wasClosed ? 'reopened' : 'created';
          } else if (wasClosed && taskRow.status === 'completed') {
            const reopenNote = `Re-opened because upstream ${forge} ${normalized.alertKind} alert #${normalized.alertId} returned to state 'open' at ${new Date().toISOString()}.`;
            const mergedNotes = taskRow.notes ? `${String(taskRow.notes)}\n${reopenNote}` : reopenNote;
            await taskManagerDB.updateTask(
              linkedTaskId,
              { status: 'todo', priority: mappedPriority, notes: mergedNotes },
              SYSTEM_INTAKE_REVIEWER_ACTOR,
              projectTarget,
              makeTx(SYSTEM_INTAKE_REVIEWER_ACTOR),
            );
            action = 'reopened';
          } else if (taskRow.status !== 'completed' && taskRow.status !== 'archived') {
            const existingPrio = (taskRow.priority as ForgeTaskPriority) ?? 'normal';
            if ((PRIORITY_RANK[mappedPriority] ?? 0) > (PRIORITY_RANK[existingPrio] ?? 0)) {
              await taskManagerDB.updateTask(
                linkedTaskId,
                { priority: mappedPriority },
                SYSTEM_INTAKE_REVIEWER_ACTOR,
                projectTarget,
                makeTx(SYSTEM_INTAKE_REVIEWER_ACTOR),
              );
            }
          }
        }
      }

      const updated = await client.query(
        `UPDATE forge_security_alerts
         SET source_id = $2, upstream_state = $3, severity = $4, mapped_priority = $5,
             secret_type = $6, title = $7, html_url = COALESCE($8, html_url), metadata = $9::jsonb,
             task_id = $10, last_seen_at = NOW(), resolved_at = $11, last_event_source = $12, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          existing.id, sourceId, normalized.upstreamState, normalized.severity, mappedPriority,
          normalized.secretType, normalized.title, normalized.htmlUrl, JSON.stringify(normalized.metadata),
          linkedTaskId, nextResolvedAt ? nextResolvedAt.toISOString() : null, eventSource,
        ],
      );
      await client.query('COMMIT');
      for (const effect of afterCommitEffects) { try { await effect(); } catch (e) { logCaughtFailure('[ForgeSecurityAlert] post-commit effect failed', e); } }
      return { alert: mapAlertRow(updated.rows[0]), action, taskId: linkedTaskId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private formatTaskDescription(
    forge: string,
    owner: string,
    repo: string,
    alert: NormalizedForgeAlert,
    mappedPriority: ForgeTaskPriority,
  ): string {
    return [
      `Automated security alert intake (${forge}: ${owner}/${repo})`,
      `Kind: ${alert.alertKind} | Alert ID: #${alert.alertId} | Severity: ${alert.severity} | Priority: ${mappedPriority}`,
      alert.htmlUrl ? `URL: ${alert.htmlUrl}` : null,
      '',
      alert.summary,
    ].filter((line) => line !== null).join('\n');
  }

  async handleInboundWebhook(
    rawSourceId: string,
    signatureHeader: string | undefined,
    eventHeader: string | undefined,
    rawBody: Buffer,
  ): Promise<{
    handled: boolean;
    event: string;
    action?: AlertIngestResult['action'];
    alert?: ForgeSecurityAlertView | null;
    taskId?: string | null;
  }> {
    const sourceId = parseUuidOrThrow(rawSourceId, 'sourceId');
    const srcRes = await pool.query('SELECT * FROM forge_alert_sources WHERE id = $1', [sourceId]);
    const source = srcRes.rows[0] as Record<string, unknown> | undefined;
    if (!source || source.webhook_enabled !== true || !source.webhook_secret_ciphertext || !source.webhook_secret_key_id) {
      throw new NotFoundFault('Webhook endpoint is not configured or enabled for this source', 'WEBHOOK_DISABLED');
    }
    this.requireKeysetConfigured();
    const secret = decryptCredentialSecret(
      String(source.webhook_secret_ciphertext),
      String(source.webhook_secret_key_id),
      `${sourceId}:webhook`,
    );
    if (!verifyGithubWebhookSignature(rawBody, signatureHeader, secret)) {
      throw new RequestFaultError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook HMAC-SHA256 signature verification failed');
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new RequestFaultError(400, 'INVALID_WEBHOOK_JSON', 'Webhook body must be valid JSON');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new RequestFaultError(400, 'INVALID_WEBHOOK_JSON', 'Webhook body must be a JSON object');
    }

    await pool.query('UPDATE forge_alert_sources SET last_webhook_at = NOW() WHERE id = $1', [sourceId]);
    const parsed = parseWebhookEventPayload(eventHeader, payload as Record<string, unknown>);
    if (parsed.kind === 'ping') return { handled: true, event: 'ping' };
    if (parsed.kind === 'ignored') return { handled: false, event: parsed.event };

    const expectedRepo = `${String(source.owner)}/${String(source.repo)}`.toLowerCase();
    if (parsed.repositoryFullName && parsed.repositoryFullName !== expectedRepo) {
      throw new RequestFaultError(
        422,
        'WEBHOOK_REPOSITORY_MISMATCH',
        'Webhook payload repository does not match the configured alert source',
      );
    }

    const ingest = await this.ingestNormalizedAlert(sourceId, parsed.alert, 'webhook');
    return {
      handled: true,
      event: eventHeader ?? parsed.alert.alertKind,
      action: ingest.action,
      alert: ingest.alert,
      taskId: ingest.taskId,
    };
  }

  async pollSource(
    rawSourceId: string,
    opts: { deliverFn?: OutboundDeliverFn; allowHttpInNonProd?: boolean } = {},
  ): Promise<PollSourceResult> {
    const sourceId = parseUuidOrThrow(rawSourceId, 'sourceId');
    const srcRes = await pool.query('SELECT * FROM forge_alert_sources WHERE id = $1', [sourceId]);
    const source = srcRes.rows[0] as Record<string, unknown> | undefined;
    if (!source) {
      throw new NotFoundFault('Forge alert source not found', 'FORGE_SOURCE_NOT_FOUND');
    }
    if (!source.token_ciphertext || !source.token_key_id || source.token_read_only_attested !== true) {
      throw new RequestFaultError(
        409,
        'READ_ONLY_TOKEN_REQUIRED',
        'Cannot poll source without an attested read-only alert token',
      );
    }
    this.requireKeysetConfigured();
    const token = decryptCredentialSecret(String(source.token_ciphertext), String(source.token_key_id), sourceId);

    const deliverFn = opts.deliverFn ?? deliverOutboundWithSsrfPolicy;
    const allowHttp = opts.allowHttpInNonProd ?? allowHttpTransportInEnv();
    const owner = String(source.owner);
    const repo = String(source.repo);
    const baseUrl = String(source.api_base_url).replace(/\/+$/, '');
    const alertKinds = Array.isArray(source.alert_kinds)
      ? (source.alert_kinds as ForgeAlertKind[]) : [...FORGE_ALERT_KINDS];

    let fetchedCount = 0;
    let createdTasks = 0;
    let reopenedTasks = 0;
    let closedTasks = 0;
    let deduplicatedCount = 0;
    let filteredBelowThresholdCount = 0;
    let kindFailures = 0;
    let lastErrorCode: string | null = null;

    for (const kind of alertKinds) {
      const endpointSegment = this.endpointSegmentForKind(kind);
      const seenOpenIds = new Set<string>();
      const visitedUrls = new Set<string>();
      let completedCleanly = true;
      let nextUrl: string | null =
        `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${endpointSegment}?state=open&per_page=${POLL_PER_PAGE}`;

      for (let page = 1; page <= MAX_POLL_PAGES_PER_KIND && nextUrl; page += 1) {
        if (visitedUrls.has(nextUrl)) {
          completedCleanly = false;
          kindFailures += 1;
          lastErrorCode = 'INVALID_PAGINATION_LINK';
          break;
        }
        visitedUrls.add(nextUrl);

        const response = await deliverFn({
          url: nextUrl,
          method: 'GET',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token}`,
            'User-Agent': 'RelayHall-Security-Alert-Intake/1.0',
            'X-GitHub-Api-Version': '2022-11-28',
          },
          maxResponseBytes: 2 * 1024 * 1024,
          timeoutMs: 10_000,
          allowHttpInNonProd: allowHttp,
        });

        if (!response.ok || !response.bodyText) {
          completedCleanly = false;
          kindFailures += 1;
          lastErrorCode = response.errorCode ?? `HTTP_${response.status ?? 0}`;
          break;
        }

        let items: unknown;
        try {
          items = JSON.parse(response.bodyText);
        } catch {
          completedCleanly = false;
          kindFailures += 1;
          lastErrorCode = 'INVALID_JSON';
          break;
        }
        if (!Array.isArray(items)) {
          completedCleanly = false;
          kindFailures += 1;
          lastErrorCode = 'UNEXPECTED_PAYLOAD_SHAPE';
          break;
        }

        for (const item of items) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const normalized = this.normalizeByKind(kind, item as Record<string, unknown>);
          if (!normalized) continue;
          fetchedCount += 1;
          if (normalized.upstreamState === 'open') seenOpenIds.add(normalized.alertId);
          const result = await this.ingestNormalizedAlert(sourceId, normalized, 'poll');
          if (result.action === 'created') createdTasks += 1;
          else if (result.action === 'reopened') reopenedTasks += 1;
          else if (result.action === 'closed') closedTasks += 1;
          else if (result.action === 'updated') deduplicatedCount += 1;
          else if (result.action === 'ignored_below_threshold') filteredBelowThresholdCount += 1;
        }

        const nextLink = resolveNextPaginationLink(
          response.headers?.link,
          baseUrl,
          owner,
          repo,
          endpointSegment,
        );
        if (nextLink.status === 'invalid') {
          completedCleanly = false;
          kindFailures += 1;
          lastErrorCode = 'INVALID_PAGINATION_LINK';
          break;
        }
        if (nextLink.status === 'none') break;
        if (page === MAX_POLL_PAGES_PER_KIND) {
          completedCleanly = false;
          break;
        }
        nextUrl = nextLink.url;
      }

      if (completedCleanly) {
        closedTasks += await this.reconcileMissingOpenAlerts(
          sourceId, baseUrl, owner, repo, kind, seenOpenIds, token, deliverFn, allowHttp,
        );
      }
    }

    const status: 'ok' | 'partial' | 'error' = kindFailures === 0
      ? 'ok' : (kindFailures < alertKinds.length ? 'partial' : 'error');

    await pool.query(
      `UPDATE forge_alert_sources
       SET last_polled_at = NOW(), last_poll_status = $2, last_poll_error_code = $3, updated_at = NOW()
       WHERE id = $1`,
      [sourceId, status, status === 'ok' ? null : lastErrorCode],
    );

    return {
      sourceId, status, errorCode: status === 'ok' ? null : lastErrorCode,
      fetchedCount, createdTasks, reopenedTasks, closedTasks, deduplicatedCount, filteredBelowThresholdCount,
    };
  }

  private endpointSegmentForKind(kind: ForgeAlertKind): string {
    if (kind === 'dependabot') return 'dependabot/alerts';
    if (kind === 'code_scanning') return 'code-scanning/alerts';
    return 'secret-scanning/alerts';
  }

  private normalizeByKind(kind: ForgeAlertKind, raw: Record<string, unknown>): NormalizedForgeAlert | null {
    if (kind === 'dependabot') return normalizeDependabotAlert(raw);
    if (kind === 'code_scanning') return normalizeCodeScanningAlert(raw);
    return normalizeSecretScanningAlert(raw);
  }

  private async reconcileMissingOpenAlerts(
    sourceId: string,
    baseUrl: string,
    owner: string,
    repo: string,
    kind: ForgeAlertKind,
    seenOpenIds: Set<string>,
    token: string,
    deliverFn: OutboundDeliverFn,
    allowHttp: boolean,
  ): Promise<number> {
    const dbOpenRes = await pool.query(
      `SELECT alert_id FROM forge_security_alerts
       WHERE source_id = $1 AND alert_kind = $2 AND upstream_state = 'open'`,
      [sourceId, kind],
    );
    const endpointSegment = this.endpointSegmentForKind(kind);
    let closedCount = 0;

    for (const row of dbOpenRes.rows) {
      const alertId = String(row.alert_id);
      if (seenOpenIds.has(alertId)) continue;

      const detailUrl = `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${endpointSegment}/${encodeURIComponent(alertId)}`;
      const detailRes = await deliverFn({
        url: detailUrl,
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'RelayHall-Security-Alert-Intake/1.0',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        maxResponseBytes: 512 * 1024,
        timeoutMs: 10_000,
        allowHttpInNonProd: allowHttp,
      });

      if (detailRes.ok && detailRes.bodyText) {
        try {
          const parsed = JSON.parse(detailRes.bodyText) as Record<string, unknown>;
          const normalized = this.normalizeByKind(kind, parsed);
          if (normalized && isClosedUpstreamState(normalized.upstreamState)) {
            const ingest = await this.ingestNormalizedAlert(sourceId, normalized, 'poll');
            if (ingest.action === 'closed') closedCount += 1;
          }
        } catch (err) {
          logCaughtWarning('[ForgeSecurityAlert] Failed parsing alert closure detail', err);
        }
      } else if (detailRes.status === 404 || detailRes.status === 410) {
        const fallbackClosed: NormalizedForgeAlert = {
          alertKind: kind,
          alertId,
          upstreamState: 'resolved',
          severity: kind === 'secret_scanning' ? 'high' : 'unknown',
          secretType: null,
          title: `[${kind}] Alert #${alertId}`,
          summary: `Upstream ${kind} alert #${alertId} is no longer present upstream (HTTP ${detailRes.status})`,
          htmlUrl: null,
          metadata: { reconciledReason: `upstream_http_${detailRes.status}` },
        };
        const ingest = await this.ingestNormalizedAlert(sourceId, fallbackClosed, 'poll');
        if (ingest.action === 'closed') closedCount += 1;
      }
    }

    return closedCount;
  }

  async pollDueSources(
    opts: { deliverFn?: OutboundDeliverFn; allowHttpInNonProd?: boolean } = {},
  ): Promise<number> {
    const dueRes = await pool.query(
      `SELECT id FROM forge_alert_sources
       WHERE poll_enabled = true
         AND token_ciphertext IS NOT NULL
         AND token_read_only_attested = true
         AND (
           last_polled_at IS NULL
           OR last_polled_at <= NOW() - (poll_interval_seconds * INTERVAL '1 second')
         )
       ORDER BY last_polled_at ASC NULLS FIRST
       LIMIT 25`,
    );
    let polled = 0;
    for (const row of dueRes.rows) {
      const id = String(row.id);
      try {
        await this.pollSource(id, opts);
        polled += 1;
      } catch (err) {
        logCaughtFailure(`[ForgeSecurityAlert] Scheduled poll failed for source ${id}`, err);
      }
    }
    return polled;
  }
}

export const forgeSecurityAlertService = new ForgeSecurityAlertService();
