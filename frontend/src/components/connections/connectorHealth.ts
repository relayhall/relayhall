import type {
  ClientDistributionPlatformStatus,
  ClientDistributionStatus,
  Connection,
  VerifiedDeviceBindingSummary,
} from '../../types/connections';

export type ConnectorIssueCategory =
  | 'version_drift'
  | 'binding_blocker'
  | 'connectivity'
  | 'manual_mode'
  | 'config_error';

export type ConnectorIssueSeverity = 'error' | 'warning' | 'info';

export interface ConnectorHealthIssue {
  id: string;
  connectorPrincipalId: string;
  connectorSlug: string;
  connectorName: string;
  category: ConnectorIssueCategory;
  categoryLabel: string;
  severity: ConnectorIssueSeverity;
  headline: string;
  summary: string;
  signature: string;
  blockerCodes: string[];
  installedVersion: string | null;
  latestVersion: string | null;
  platform: string | null;
  steps: string[];
  cliCommands: string[];
  agentPrompt: string;
  settingsHref: string;
}

export interface ConnectorHealthDismissal {
  connectorPrincipalId: string;
  category: ConnectorIssueCategory;
  mode: 'acknowledged' | 'ignored';
  signature: string;
  connectorName: string;
  headline: string;
  updatedAt: string;
}

const STORAGE_PREFIX = 'relayhall.connectorHealthDismissals.v1';

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  preTag: string | null;
  preNum: number | null;
}

function parseVersion(raw: string | null | undefined): ParsedVersion | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0];
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9.-]+))?$/);
  if (!match) return null;
  const pre = match[4] ?? null;
  let preTag: string | null = pre;
  let preNum: number | null = null;
  if (pre) {
    const preMatch = pre.match(/^([A-Za-z-]+)\.(\d+)$/);
    if (preMatch) {
      preTag = preMatch[1].toLowerCase();
      preNum = Number(preMatch[2]);
    }
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    preTag,
    preNum,
  };
}

/**
 * Compares two RelayHall semver/pre-release strings (`1.0.0-beta.272` vs `1.0.0-beta.274`).
 * Returns `< 0` when `a < b`, `0` when equal, `> 0` when `a > b`, or `null` if either cannot be parsed.
 */
export function compareRelayHallVersions(a: string | null | undefined, b: string | null | undefined): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (pa[key] !== pb[key]) return pa[key] - pb[key];
  }
  if (pa.preTag === null && pb.preTag === null) return 0;
  if (pa.preTag === null) return 1;
  if (pb.preTag === null) return -1;
  if (pa.preTag !== pb.preTag) return pa.preTag.localeCompare(pb.preTag);
  if (pa.preNum !== null && pb.preNum !== null) return pa.preNum - pb.preNum;
  return (pa.preTag ?? '').localeCompare(pb.preTag ?? '');
}

function resolveTargetPlatformStatus(
  platform: string | null,
  clientStatus: ClientDistributionStatus | null,
): ClientDistributionPlatformStatus | null {
  if (!clientStatus?.configured || !Array.isArray(clientStatus.platforms)) return null;
  const servable = clientStatus.platforms.filter((entry) => entry.servable && entry.version);
  if (servable.length === 0) return null;
  if (platform) {
    const exact = servable.find((entry) => entry.platform.toLowerCase() === platform.toLowerCase());
    if (exact) return exact;
  }
  // Fallback when a connector has not yet reported its host platform key.
  return servable.reduce<ClientDistributionPlatformStatus>((best, candidate) => {
    const cmp = compareRelayHallVersions(candidate.version, best.version);
    return cmp !== null && cmp > 0 ? candidate : best;
  }, servable[0]);
}

function dismissalKey(connectorPrincipalId: string, category: ConnectorIssueCategory): string {
  return `${connectorPrincipalId.trim().toLowerCase()}::${category}`;
}

function storageKey(principalId: string | null | undefined): string {
  return `${STORAGE_PREFIX}.${principalId && principalId.trim() ? principalId.trim() : 'anonymous'}`;
}

export function loadConnectorHealthDismissals(
  principalId: string | null | undefined,
): Record<string, ConnectorHealthDismissal> {
  try {
    const raw = window.localStorage.getItem(storageKey(principalId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, ConnectorHealthDismissal> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const entry = v as Partial<ConnectorHealthDismissal>;
      if (
        typeof entry.connectorPrincipalId === 'string'
        && typeof entry.category === 'string'
        && (entry.mode === 'acknowledged' || entry.mode === 'ignored')
        && typeof entry.signature === 'string'
      ) {
        result[k] = {
          connectorPrincipalId: entry.connectorPrincipalId,
          category: entry.category as ConnectorIssueCategory,
          mode: entry.mode,
          signature: entry.signature,
          connectorName: typeof entry.connectorName === 'string' ? entry.connectorName : entry.connectorPrincipalId,
          headline: typeof entry.headline === 'string' ? entry.headline : entry.category,
          updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString(),
        };
      }
    }
    return result;
  } catch {
    return {};
  }
}

function saveConnectorHealthDismissals(
  principalId: string | null | undefined,
  map: Record<string, ConnectorHealthDismissal>,
): Record<string, ConnectorHealthDismissal> {
  try {
    if (Object.keys(map).length === 0) {
      window.localStorage.removeItem(storageKey(principalId));
    } else {
      window.localStorage.setItem(storageKey(principalId), JSON.stringify(map));
    }
  } catch {
    // Storage quota or privacy mode: fail soft while keeping in-memory state.
  }
  return map;
}

export function acknowledgeConnectorIssue(
  principalId: string | null | undefined,
  issue: ConnectorHealthIssue,
): Record<string, ConnectorHealthDismissal> {
  const current = loadConnectorHealthDismissals(principalId);
  const next: Record<string, ConnectorHealthDismissal> = {
    ...current,
    [dismissalKey(issue.connectorPrincipalId, issue.category)]: {
      connectorPrincipalId: issue.connectorPrincipalId,
      category: issue.category,
      mode: 'acknowledged',
      signature: issue.signature,
      connectorName: issue.connectorName,
      headline: issue.headline,
      updatedAt: new Date().toISOString(),
    },
  };
  return saveConnectorHealthDismissals(principalId, next);
}

export function ignoreConnectorIssueCategory(
  principalId: string | null | undefined,
  issue: ConnectorHealthIssue,
): Record<string, ConnectorHealthDismissal> {
  const current = loadConnectorHealthDismissals(principalId);
  const next: Record<string, ConnectorHealthDismissal> = {
    ...current,
    [dismissalKey(issue.connectorPrincipalId, issue.category)]: {
      connectorPrincipalId: issue.connectorPrincipalId,
      category: issue.category,
      mode: 'ignored',
      signature: '*',
      connectorName: issue.connectorName,
      headline: issue.headline,
      updatedAt: new Date().toISOString(),
    },
  };
  return saveConnectorHealthDismissals(principalId, next);
}

export function restoreConnectorIssue(
  principalId: string | null | undefined,
  connectorPrincipalId: string,
  category: ConnectorIssueCategory,
): Record<string, ConnectorHealthDismissal> {
  const current = loadConnectorHealthDismissals(principalId);
  const key = dismissalKey(connectorPrincipalId, category);
  if (!(key in current)) return current;
  const next = { ...current };
  delete next[key];
  return saveConnectorHealthDismissals(principalId, next);
}

export function dismissalMapFromList(
  rows: ConnectorHealthDismissal[],
): Record<string, ConnectorHealthDismissal> {
  const map: Record<string, ConnectorHealthDismissal> = {};
  for (const row of rows) {
    if (
      typeof row?.connectorPrincipalId === 'string'
      && typeof row?.category === 'string'
      && (row?.mode === 'acknowledged' || row?.mode === 'ignored')
      && typeof row?.signature === 'string'
    ) {
      map[dismissalKey(row.connectorPrincipalId, row.category)] = row;
    }
  }
  return map;
}

export function cacheConnectorHealthDismissals(
  principalId: string | null | undefined,
  map: Record<string, ConnectorHealthDismissal>,
): Record<string, ConnectorHealthDismissal> {
  return saveConnectorHealthDismissals(principalId, map);
}

export function isApiOnlyConnectorIssueSource(
  item: VerifiedDeviceBindingSummary,
  conn?: Connection,
): boolean {
  if (item.isApiOnly) return true;
  if (!conn) return false;
  const tier = (conn.telemetryTier ?? 'none').toLowerCase();
  if (tier !== 'none') return false;
  const live = (conn.credentials ?? []).filter((c) => c.state === 'live');
  if (live.length === 0) return false;
  const allApiTransport = live.every((c) => c.transport === 'api');
  const metricsReadOnly = live.every((c) => {
    const scopes = c.effectiveScopes?.length ? c.effectiveScopes : c.scopes;
    return scopes.length > 0 && scopes.every((sc) => sc === 'metrics:read');
  });
  return allApiTransport || metricsReadOnly;
}

const HOSTNAME_PLATFORM_SUFFIX_RE = /\s*\((?:windows|macos|darwin|linux|win32)(?:-(?:x64|arm64))?\)\s*$/i;

export function normalizeHostnameKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (lower === 'unknown' || lower === 'unknown device') return null;
  const stripped = cleaned.replace(HOSTNAME_PLATFORM_SUFFIX_RE, '').trim().toLowerCase();
  return stripped || lower;
}

export function dedupeNormalizedHostnames(hostnames: ReadonlyArray<string | null | undefined>): string[] {
  const byKey = new Map<string, string>();
  for (const h of hostnames) {
    if (typeof h !== 'string') continue;
    const display = h.replace(/\s+/g, ' ').trim();
    const key = normalizeHostnameKey(display);
    if (!display || !key || byKey.has(key)) continue;
    byKey.set(key, display);
  }
  return [...byKey.values()];
}

export function isSingleConfirmedDeviceFingerprint(
  item: Pick<VerifiedDeviceBindingSummary, 'bindingState' | 'deviceFingerprintShort' | 'launchBlockers'> | null | undefined,
): boolean {
  if (!item) return false;
  return (
    item.bindingState === 'confirmed'
    && Boolean(item.deviceFingerprintShort)
    && !(item.launchBlockers ?? []).includes('binding_conflicting')
  );
}

/**
 * Interactive manual-only / notification-only / ring-not-supported harnesses
 * (such as VS Code) do not run a background wake ring daemon to send
 * `/device-bindings/contact` heartbeats; `binding_unknown` and `device_unknown`
 * are non-actionable false alarms unless an explicit binding was revoked/lost/conflicted.
 */
export function isManualOrRingUnsupportedConnector(item: VerifiedDeviceBindingSummary): boolean {
  if (item.wakeRingState === 'not_supported') return true;
  const blockers = item.launchBlockers ?? [];
  const manualOnly =
    item.adapterQualification === 'manual_only'
    || item.adapterQualification === 'notification_only'
    || blockers.includes('manual_start_only')
    || blockers.includes('notification_only');
  return manualOnly && !item.bindingId && item.bindingState === 'unknown';
}

export function isMultipleHostnamesCardDismissed(
  connection: Connection,
  dismissals: Record<string, ConnectorHealthDismissal>,
): boolean {
  const entry = dismissals[dismissalKey(connection.principalId, 'config_error')];
  if (!entry) return false;
  if (entry.mode === 'ignored') return true;
  if (entry.mode !== 'acknowledged') return false;
  if (!entry.signature.includes('multiple_hostnames')) return false;
  const normalized = dedupeNormalizedHostnames(connection.reportedHostnames ?? []);
  const sigHostPart = entry.signature.split(':')[2] ?? '';
  if (!sigHostPart || normalized.length === 0) return true;
  return sigHostPart === normalized.join(',');
}

export function isConnectorIssueHidden(
  issue: ConnectorHealthIssue,
  dismissals: Record<string, ConnectorHealthDismissal>,
): ConnectorHealthDismissal | null {
  const entry = dismissals[dismissalKey(issue.connectorPrincipalId, issue.category)];
  if (!entry) return null;
  if (entry.mode === 'ignored') return entry;
  if (entry.mode === 'acknowledged' && entry.signature === issue.signature) return entry;
  return null;
}

const BINDING_BLOCKERS = new Set([
  'binding_unknown',
  'binding_pending_confirmation',
  'binding_conflicting',
  'binding_stale',
  'binding_revoked',
  'binding_lost',
]);

const CONNECTIVITY_BLOCKERS = new Set([
  'device_unknown',
  'device_offline',
]);

const MANUAL_BLOCKERS = new Set([
  'manual_start_only',
  'notification_only',
  'adapter_unsupported',
]);

const CONFIG_BLOCKERS = new Set([
  'no_active_credential',
  'connector_held',
  'connector_draft',
  'principal_inactive',
]);

function launcherNameForPlatform(platform: string | null): string {
  return platform?.toLowerCase().startsWith('windows') ? 'relayhall.cmd' : 'relayhall';
}

function buildUpdatePrompt(
  slug: string,
  boardOrigin: string,
  installedVersion: string | null,
  latestVersion: string,
  platform: string | null,
): string {
  const bin = launcherNameForPlatform(platform);
  return [
    `Update and verify my local RelayHall connector "${slug}" against ${boardOrigin}:`,
    `1. Confirm connectivity and current status: \`${bin} connector check --name ${slug}\``,
    `2. Upgrade from ${installedVersion ?? 'current version'} to v${latestVersion}: \`${bin} connector update --name ${slug} --yes\``,
    `3. If \`connector update\` refuses because this older install has neither a publisher key nor a pinned instance key, re-pair/re-install once with \`${bin} connector install --name ${slug} --board ${boardOrigin} --yes\`.`,
    `4. Verify the upgraded install and service health: \`${bin} connector doctor --name ${slug} --json\` and \`${bin} connector check --name ${slug}\``,
    '5. Report the updated client version and check output without printing credentials or tokens.',
  ].join('\n');
}

function buildDiagnosticPrompt(
  slug: string,
  boardOrigin: string,
  categoryLabel: string,
  blockerCodes: string[],
  platform: string | null,
): string {
  const bin = launcherNameForPlatform(platform);
  const blockers = blockerCodes.length > 0 ? blockerCodes.join(', ') : categoryLabel;
  return [
    `Diagnose and repair my local RelayHall connector "${slug}" for ${boardOrigin} (${blockers}):`,
    `1. Inspect local connector custody, service daemon, and wake status: \`${bin} connector doctor --name ${slug} --json\``,
    `2. Run a live HTTPS check and contact report: \`${bin} connector check --name ${slug}\``,
    '3. If the host bundle is behind or misconfigured, upgrade (`connector update --yes`) or align ring policy, then re-run `connector check`.',
    '4. Report what changed and what still requires human confirmation on the Connections page — never print secrets or tokens.',
  ].join('\n');
}

/**
 * Derives categorized, actionable connector health / version drift / readiness
 * notices from live device-inventory rows, published client distribution status,
 * and optional own-connections telemetry metadata.
 */
export function deriveConnectorHealthIssues(input: {
  inventory: VerifiedDeviceBindingSummary[];
  clientStatus: ClientDistributionStatus | null;
  connections?: Connection[];
  boardOrigin?: string;
}): ConnectorHealthIssue[] {
  const boardOrigin = (input.boardOrigin || 'https://your-relayhall-board').replace(/\/+$/, '');
  const connectionByPrincipal = new Map<string, Connection>();
  for (const conn of input.connections ?? []) {
    connectionByPrincipal.set(conn.principalId, conn);
  }

  const issues: ConnectorHealthIssue[] = [];

  for (const item of input.inventory ?? []) {
    if (!item || item.serviceStatus === 'retired' || item.bindingState === 'retired') continue;
    const principalId = typeof item.connectorPrincipalId === 'string' ? item.connectorPrincipalId : '';
    if (!principalId && !item.slug && !item.providerName && !item.clientVersion && !Array.isArray(item.launchBlockers)) {
      continue;
    }
    const slug = item.slug || (principalId ? principalId.slice(0, 8) : 'connector');
    const name = item.providerName || slug;
    const settingsHref = principalId
      ? `/settings/connections?connector=${encodeURIComponent(principalId)}`
      : '/settings/connections';
    const conn = principalId ? connectionByPrincipal.get(principalId) : undefined;
    const bin = launcherNameForPlatform(item.platform);

    // 1. Outdated client version (version drift vs served client status)
    const targetPlatform = resolveTargetPlatformStatus(item.platform, input.clientStatus);
    if (item.clientVersion && targetPlatform?.version) {
      const cmp = compareRelayHallVersions(item.clientVersion, targetPlatform.version);
      if (cmp !== null && cmp < 0) {
        const updateCmd = `${bin} connector update --name ${slug} --yes`;
        const checkCmd = `${bin} connector check --name ${slug}`;
        const doctorCmd = `${bin} connector doctor --name ${slug} --json`;
        const reinstallCmd = `${bin} connector install --name ${slug} --board ${boardOrigin} --yes`;
        issues.push({
          id: `${principalId || slug}:version_drift`,
          connectorPrincipalId: principalId,
          connectorSlug: slug,
          connectorName: name,
          category: 'version_drift',
          categoryLabel: 'Client update available',
          severity: 'warning',
          headline: `${name} is on v${item.clientVersion} (latest v${targetPlatform.version})`,
          summary: `${name}${item.platform ? ` (${item.platform})` : ''} last reported client v${item.clientVersion}, behind served bundle v${targetPlatform.version}.`,
          signature: `${item.clientVersion}->${targetPlatform.version}`,
          blockerCodes: ['client_version_outdated'],
          installedVersion: item.clientVersion,
          latestVersion: targetPlatform.version,
          platform: item.platform,
          steps: [
            `Run \`${updateCmd}\` on the connector host to download and verify v${targetPlatform.version}.`,
            `If the local client has neither a publisher key nor a pinned instance key, re-pair cleanly with \`${reinstallCmd}\`.`,
            `Run \`${checkCmd}\` to confirm the daemon restarts cleanly and reports v${targetPlatform.version}.`,
          ],
          cliCommands: [updateCmd, checkCmd, doctorCmd, reinstallCmd],
          agentPrompt: buildUpdatePrompt(slug, boardOrigin, item.clientVersion, targetPlatform.version, item.platform),
          settingsHref,
        });
      }
    }

    const blockers = item.launchBlockers ?? [];
    const apiOnly = isApiOnlyConnectorIssueSource(item, conn);
    const manualOrRingUnsupported = isManualOrRingUnsupportedConnector(item);
    const suppressUnresolvableDevice = apiOnly || manualOrRingUnsupported;
    const hasExplicitDeviceBinding = Boolean(item.bindingId) && item.bindingState !== 'unknown';
    const bindingBlockers = blockers.filter((b) => (
      BINDING_BLOCKERS.has(b) && !(suppressUnresolvableDevice && !hasExplicitDeviceBinding && b === 'binding_unknown')
    ));
    if (item.isUnboundLiveRegistration && !suppressUnresolvableDevice && bindingBlockers.length === 0) {
      bindingBlockers.push(`binding_${item.bindingState}`);
    }

    // 2. Device binding / trust blockers (`binding_unknown`, `binding_conflicting`, etc.)
    if (bindingBlockers.length > 0) {
      const severe = bindingBlockers.some((b) => (
        b === 'binding_conflicting' || b === 'binding_revoked' || b === 'binding_lost'
      ));
      const detail = item.conflictReason || item.staleReason || item.revokedReason;
      const checkCmd = `${bin} connector check --name ${slug}`;
      const doctorCmd = `${bin} connector doctor --name ${slug} --json`;
      issues.push({
        id: `${principalId || slug}:binding_blocker`,
        connectorPrincipalId: principalId,
        connectorSlug: slug,
        connectorName: name,
        category: 'binding_blocker',
        categoryLabel: 'Device binding',
        severity: severe ? 'error' : 'warning',
        headline: `${name}: ${bindingBlockers.join(', ')}`,
        summary: detail
          ? `${name} has binding state "${item.bindingState}" (${detail}).`
          : `${name} has unverified or blocked device binding (${bindingBlockers.join(', ')}).`,
        signature: `${item.bindingState}:${bindingBlockers.join(',')}:${detail ?? ''}`,
        blockerCodes: bindingBlockers,
        installedVersion: item.clientVersion,
        latestVersion: targetPlatform?.version ?? null,
        platform: item.platform,
        steps: [
          `Open Connections for ${name} to confirm, repair, or revoke the bound computer identity.`,
          `On the host computer, run \`${checkCmd}\` so the connector sends a signed device heartbeat.`,
        ],
        cliCommands: [checkCmd, doctorCmd],
        agentPrompt: buildDiagnosticPrompt(slug, boardOrigin, 'Device binding', bindingBlockers, item.platform),
        settingsHref,
      });
    }

    // 3. Connectivity / host contact blockers (`device_unknown`, `device_offline`, stale telemetry)
    const connBlockers = blockers.filter((b) => (
      CONNECTIVITY_BLOCKERS.has(b) && !(suppressUnresolvableDevice && !hasExplicitDeviceBinding && b === 'device_unknown')
    ));
    const telemetryStale = Boolean(conn?.staleTelemetry?.state === 'stale' && !conn.staleAlertMuted);
    if (telemetryStale) connBlockers.push('telemetry_stale');
    if (connBlockers.length > 0) {
      const checkCmd = `${bin} connector check --name ${slug}`;
      const doctorCmd = `${bin} connector doctor --name ${slug} --json`;
      issues.push({
        id: `${principalId || slug}:connectivity`,
        connectorPrincipalId: principalId,
        connectorSlug: slug,
        connectorName: name,
        category: 'connectivity',
        categoryLabel: 'Host contact & telemetry',
        severity: 'warning',
        headline: `${name}: ${connBlockers.join(', ')}`,
        summary: connBlockers.includes('device_unknown')
          ? `${name} has not sent a live host contact heartbeat yet (${item.reportingFreshness}).`
          : `${name} host availability is "${item.availability}" (reporting: ${item.reportingFreshness}).`,
        signature: `${item.availability}:${item.reportingFreshness}:${connBlockers.join(',')}`,
        blockerCodes: connBlockers,
        installedVersion: item.clientVersion,
        latestVersion: targetPlatform?.version ?? null,
        platform: item.platform,
        steps: [
          `Verify the background connector service is running on its host machine via \`${doctorCmd}\`.`,
          `Run \`${checkCmd}\` to refresh device contact and confirm HTTPS reachability.`,
        ],
        cliCommands: [doctorCmd, checkCmd],
        agentPrompt: buildDiagnosticPrompt(slug, boardOrigin, 'Host contact & telemetry', connBlockers, item.platform),
        settingsHref,
      });
    }

    // 4. Manual-start / notification-only / adapter mode blockers (suppressed for API-only / metrics:read connectors)
    const manualBlockers = apiOnly ? [] : blockers.filter((b) => MANUAL_BLOCKERS.has(b));
    if (!apiOnly && item.launchReadiness === 'manual_only' && manualBlockers.length === 0) {
      manualBlockers.push('manual_start_only');
    }
    if (manualBlockers.length > 0) {
      const enableCmd = `${bin} connector enable --name ${slug}`;
      const doctorCmd = `${bin} connector doctor --name ${slug} --json`;
      issues.push({
        id: `${principalId || slug}:manual_mode`,
        connectorPrincipalId: principalId,
        connectorSlug: slug,
        connectorName: name,
        category: 'manual_mode',
        categoryLabel: 'Manual / notify mode',
        severity: 'info',
        headline: `${name}: ${manualBlockers.join(', ')}`,
        summary: `${name} is registered in manual or notification-only mode (${item.adapterQualification}); unattended task dispatch is disabled.`,
        signature: `${item.adapterQualification}:${item.launchReadiness}:${manualBlockers.join(',')}`,
        blockerCodes: manualBlockers,
        installedVersion: item.clientVersion,
        latestVersion: targetPlatform?.version ?? null,
        platform: item.platform,
        steps: [
          `If you want unattended execution on this host, run \`${doctorCmd}\` and \`${enableCmd}\`.`,
          'If this connector is intentionally manual or notify-only, click Ignore category below.',
        ],
        cliCommands: [doctorCmd, enableCmd],
        agentPrompt: buildDiagnosticPrompt(slug, boardOrigin, 'Manual / notify mode', manualBlockers, item.platform),
        settingsHref,
      });
    }

    // 5. Configuration, credential, hold, or multi-host errors
    const cfgBlockers = blockers.filter((b) => (
      CONFIG_BLOCKERS.has(b) && !(apiOnly && b === 'connector_draft')
    ));
    const rawHosts = conn?.reportedHostnames ?? item.reportedHostnames ?? [];
    const normalizedHosts = dedupeNormalizedHostnames(rawHosts);
    const singleConfirmedDevice = isSingleConfirmedDeviceFingerprint(item)
      || isSingleConfirmedDeviceFingerprint(conn?.verifiedDevice);
    const hasDistinctMultiHost = !singleConfirmedDevice && (
      normalizedHosts.length > 1
      || (Boolean(conn?.multipleHostnamesDetected) && rawHosts.length === 0)
    );
    if (hasDistinctMultiHost) cfgBlockers.push('multiple_hostnames');
    if (cfgBlockers.length > 0) {
      const checkCmd = `${bin} connector check --name ${slug}`;
      const isError = cfgBlockers.some((b) => b === 'no_active_credential' || b === 'principal_inactive');
      issues.push({
        id: `${principalId || slug}:config_error`,
        connectorPrincipalId: principalId,
        connectorSlug: slug,
        connectorName: name,
        category: 'config_error',
        categoryLabel: 'Configuration & credentials',
        severity: isError ? 'error' : 'warning',
        headline: `${name}: ${cfgBlockers.join(', ')}`,
        summary: cfgBlockers.includes('no_active_credential')
          ? `${name} has no active credential; open Connections to inspect credential status.`
          : `${name} has configuration conditions: ${cfgBlockers.join(', ')}.`,
        signature: `${cfgBlockers.join(',')}:${item.held ? 'held' : 'open'}:${normalizedHosts.join(',')}`,
        blockerCodes: cfgBlockers,
        installedVersion: item.clientVersion,
        latestVersion: targetPlatform?.version ?? null,
        platform: item.platform,
        steps: [
          `Open Connections for ${name} to inspect credentials, holds, or duplicate hostnames.`,
          `Confirm local configuration on the host with \`${checkCmd}\`.`,
        ],
        cliCommands: [checkCmd],
        agentPrompt: buildDiagnosticPrompt(slug, boardOrigin, 'Configuration & credentials', cfgBlockers, item.platform),
        settingsHref,
      });
    }
  }

  const rank: Record<ConnectorIssueSeverity, number> = { error: 0, warning: 1, info: 2 };
  issues.sort((a, b) => rank[a.severity] - rank[b.severity] || a.connectorName.localeCompare(b.connectorName));
  return issues;
}
