/**
 * ConnectorDeviceBindingService — Task e40a192e:
 * Verified device ownership, per-account/per-organization connector inventory,
 * explicit binding lifecycle (pair, confirm, rename, move, repair, rotate,
 * retire, loss), separation of reporting freshness from launch readiness,
 * non-disclosure across viewers, and fail-closed delivery routing with
 * auditable delivery receipts (no label guessing, no automatic migration, no
 * failover to similarly named devices).
 */
import crypto from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import {
  DeviceNameError,
  resolveDistinctReportedHostnames,
  sanitizeDeviceName,
  sanitizeReportedHostname,
} from '../utils/deviceName';

export type BindingState =
  | 'confirmed'
  | 'pending_confirmation'
  | 'unknown'
  | 'stale'
  | 'conflicting'
  | 'revoked'
  | 'lost'
  | 'retired';

export type DeviceAvailability = 'online' | 'offline' | 'unknown';
export type ReportingFreshness = 'fresh' | 'stale' | 'never_contacted';
export type LaunchReadiness = 'ready' | 'not_ready' | 'manual_only' | 'disabled';
export type AdapterQualification = 'qualified' | 'manual_only' | 'notification_only' | 'unsupported';
export type DeliveryChannel = 'wake_ws' | 'webhook' | 'poll' | 'test_channel' | 'none';
export type DeliveryOutcome =
  | 'delivered'
  | 'refused'
  | 'offline'
  | 'stale'
  | 'conflicting'
  | 'unknown'
  | 'revoked'
  | 'lost'
  | 'retired'
  | 'unconfirmed'
  | 'draft_connector';

export interface Queryable {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }>;
}

export class ConnectorDeviceBindingError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly field?: string,
  ) {
    super(message);
    this.name = 'ConnectorDeviceBindingError';
  }
}

export const DEFAULT_REPORTING_FRESHNESS_WINDOW_MS = 5 * 60_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ORG_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOKEN_SHAPED_RE = /\brh_[a-z]+_[A-Za-z0-9]{6,64}\.[A-Za-z0-9_-]{20,128}\b/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export const ALLOWED_CAPABILITIES = new Set([
  'notify',
  'implement',
  'verify',
  'shepherd',
  'metrics',
]);

export const ADAPTER_QUALIFICATIONS = new Set<AdapterQualification>([
  'qualified',
  'manual_only',
  'notification_only',
  'unsupported',
]);

export function normalizeOrganizationKey(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return 'default';
  if (typeof raw !== 'string') {
    throw new ConnectorDeviceBindingError(422, 'INVALID_ORGANIZATION_KEY', 'organizationKey must be a string', 'organizationKey');
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return 'default';
  if (!ORG_KEY_RE.test(trimmed)) {
    throw new ConnectorDeviceBindingError(
      422,
      'INVALID_ORGANIZATION_KEY',
      'organizationKey must be 1-128 alphanumeric, dot, underscore, colon, or hyphen characters',
      'organizationKey',
    );
  }
  return trimmed;
}

export function normalizeSha256Hex(raw: unknown, field: string, required = true): string | null {
  if (raw === undefined || raw === null || raw === '') {
    if (required) {
      throw new ConnectorDeviceBindingError(422, 'INVALID_DEVICE_IDENTITY', `${field} is required`, field);
    }
    return null;
  }
  if (typeof raw !== 'string') {
    throw new ConnectorDeviceBindingError(422, 'INVALID_DEVICE_IDENTITY', `${field} must be a 64-char hex SHA-256`, field);
  }
  const lower = raw.trim().toLowerCase();
  if (!SHA256_RE.test(lower)) {
    throw new ConnectorDeviceBindingError(422, 'INVALID_DEVICE_IDENTITY', `${field} must be a 64-char lowercase hex SHA-256`, field);
  }
  return lower;
}

/**
 * Computes a deterministic SHA-256 digest of a raw client/device key material
 * string (never from an advisory display name or hostname).
 */
export function sha256DeviceIdentity(rawMaterial: string): string {
  return crypto.createHash('sha256').update(rawMaterial, 'utf8').digest('hex');
}

export function normalizeDisplayAlias(raw: unknown, field = 'displayAlias'): string {
  try {
    const cleaned = sanitizeDeviceName(raw, field);
    if (!cleaned) {
      throw new ConnectorDeviceBindingError(422, 'INVALID_DEVICE_ALIAS', `${field} is required`, field);
    }
    return cleaned;
  } catch (err) {
    if (err instanceof ConnectorDeviceBindingError) throw err;
    const msg = err instanceof DeviceNameError ? err.message : `Invalid ${field}`;
    throw new ConnectorDeviceBindingError(422, 'INVALID_DEVICE_ALIAS', msg, field);
  }
}

export function normalizeWorkingLocation(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new ConnectorDeviceBindingError(422, 'INVALID_WORKING_LOCATION', 'workingLocation must be a string', 'workingLocation');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 256 || CONTROL_CHARS_RE.test(trimmed)) {
    throw new ConnectorDeviceBindingError(422, 'INVALID_WORKING_LOCATION', 'workingLocation is too long or has control characters', 'workingLocation');
  }
  if (TOKEN_SHAPED_RE.test(trimmed)) {
    throw new ConnectorDeviceBindingError(422, 'SECRET_NOT_ALLOWED', 'workingLocation must not contain credential tokens', 'workingLocation');
  }
  return trimmed;
}

export function normalizeCapabilities(raw: unknown): string[] {
  if (raw === undefined || raw === null) return ['notify'];
  if (!Array.isArray(raw)) {
    throw new ConnectorDeviceBindingError(422, 'INVALID_CAPABILITIES', 'enabledCapabilities must be an array', 'enabledCapabilities');
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new ConnectorDeviceBindingError(422, 'INVALID_CAPABILITIES', 'Capability entries must be strings', 'enabledCapabilities');
    }
    const clean = item.trim().toLowerCase();
    if (!ALLOWED_CAPABILITIES.has(clean)) {
      throw new ConnectorDeviceBindingError(422, 'INVALID_CAPABILITIES', `Unsupported capability '${clean}'`, 'enabledCapabilities');
    }
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

export function normalizeOptionalPlatform(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new ConnectorDeviceBindingError(422, 'INVALID_PLATFORM', 'platform must be a string', 'platform');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ConnectorDeviceBindingError(422, 'INVALID_PLATFORM', 'platform must not be empty', 'platform');
  }
  if (trimmed.length > 64 || CONTROL_CHARS_RE.test(trimmed) || TOKEN_SHAPED_RE.test(trimmed)) {
    throw new ConnectorDeviceBindingError(
      422,
      'INVALID_PLATFORM',
      'platform must be 1-64 characters without control characters or tokens',
      'platform',
    );
  }
  return trimmed;
}

export function normalizeOptionalCapabilities(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null;
  return normalizeCapabilities(raw);
}

export function normalizeOptionalAdapterQualification(raw: unknown): AdapterQualification | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !ADAPTER_QUALIFICATIONS.has(raw as AdapterQualification)) {
    throw new ConnectorDeviceBindingError(
      422,
      'INVALID_ADAPTER_QUALIFICATION',
      'adapterQualification must be qualified, manual_only, notification_only, or unsupported',
      'adapterQualification',
    );
  }
  return raw as AdapterQualification;
}

export function normalizeAdapterQualification(raw: unknown): AdapterQualification {
  if (raw === undefined || raw === null || raw === '') return 'manual_only';
  return normalizeOptionalAdapterQualification(raw)!;
}

export interface DeviceReadinessInput {
  serviceStatus: string;
  principalStatus: string;
  held: boolean;
  hasActiveCredential: boolean;
  bindingState: BindingState;
  availability: DeviceAvailability;
  lastContactAt: string | null;
  lastReportAt: string | null;
  adapterQualification: AdapterQualification;
  wakeRingState?: 'on' | 'off' | 'not_supported' | null;
  isApiOnly?: boolean;
  nowMs?: number;
  freshnessWindowMs?: number;
}

export interface DeviceReadinessResult {
  reportingFreshness: ReportingFreshness;
  launchReadiness: LaunchReadiness;
  launchBlockers: string[];
}

export function classifyApiOnlyConnector(input: {
  activeCredentialCount: number;
  activeTransports: string[];
  activeScopes: string[];
  telemetryTier: string | null | undefined;
  deliveryMode: string | null | undefined;
}): boolean {
  if (input.activeCredentialCount <= 0) return false;
  const tier = (input.telemetryTier || 'none').toLowerCase();
  const mode = (input.deliveryMode || 'none').toLowerCase();
  if (tier !== 'none' || mode !== 'none') return false;
  const transports = input.activeTransports.map((t) => t.toLowerCase()).filter(Boolean);
  const scopes = input.activeScopes.map((s) => s.trim()).filter(Boolean);
  const allApiTransport = transports.length > 0 && transports.every((t) => t === 'api');
  const metricsReadOnly = scopes.length > 0 && scopes.every((s) => s === 'metrics:read');
  return allApiTransport || metricsReadOnly;
}

/**
 * Explicitly separates reporting freshness (whether telemetry/client-state
 * arrived recently) from readiness to launch (verified confirmed device +
 * online availability + published non-held connector + qualified adapter).
 * API-only / metrics:read connectors (such as Prometheus scrapers) do not
 * run a local task-runner daemon, so false draft/device/manual blockers are
 * suppressed unless an explicit binding was revoked/lost/conflicting.
 */
export function computeDeviceReadiness(input: DeviceReadinessInput): DeviceReadinessResult {
  const nowMs = input.nowMs ?? Date.now();
  const windowMs = input.freshnessWindowMs ?? DEFAULT_REPORTING_FRESHNESS_WINDOW_MS;
  const apiOnly = Boolean(input.isApiOnly);
  const ringNotSupported = input.wakeRingState === 'not_supported';
  const suppressUnresolvableDevice = apiOnly || ringNotSupported;

  let reportingFreshness: ReportingFreshness = 'never_contacted';
  if (input.lastReportAt) {
    const reportMs = Date.parse(input.lastReportAt);
    reportingFreshness = Number.isFinite(reportMs) && nowMs - reportMs <= windowMs ? 'fresh' : 'stale';
  }

  const blockers: string[] = [];
  if (input.serviceStatus === 'draft' && !apiOnly) blockers.push('connector_draft');
  else if (input.serviceStatus === 'retired') blockers.push('connector_retired');
  if (input.principalStatus !== 'active') blockers.push('principal_inactive');
  if (input.held) blockers.push('connector_held');
  if (!input.hasActiveCredential) blockers.push('no_active_credential');
  if (input.bindingState !== 'confirmed' && !(suppressUnresolvableDevice && input.bindingState === 'unknown')) {
    blockers.push(`binding_${input.bindingState}`);
  }
  if (input.availability !== 'online' && !(suppressUnresolvableDevice && input.availability === 'unknown')) {
    blockers.push(`device_${input.availability}`);
  }
  if (!apiOnly) {
    if (input.adapterQualification === 'manual_only') blockers.push('manual_start_only');
    else if (input.adapterQualification === 'notification_only') blockers.push('notification_only');
    else if (input.adapterQualification === 'unsupported') blockers.push('adapter_unsupported');
  }

  let launchReadiness: LaunchReadiness;
  if (
    input.serviceStatus === 'retired'
    || input.principalStatus !== 'active'
    || input.bindingState === 'revoked'
    || input.bindingState === 'lost'
    || input.bindingState === 'retired'
  ) {
    launchReadiness = 'disabled';
  } else if (blockers.length === 0) {
    launchReadiness = 'ready';
  } else if (
    (input.bindingState === 'confirmed' || (ringNotSupported && input.bindingState === 'unknown'))
    && input.serviceStatus === 'published'
    && !input.held
    && input.hasActiveCredential
    && (input.availability === 'online' || (ringNotSupported && input.availability === 'unknown'))
    && input.adapterQualification !== 'qualified'
  ) {
    launchReadiness = 'manual_only';
  } else {
    launchReadiness = 'not_ready';
  }

  return {
    reportingFreshness,
    launchReadiness,
    launchBlockers: blockers,
  };
}

export interface ConnectorDeviceInventoryEntry {
  serviceId: string | null;
  connectorPrincipalId: string;
  slug: string;
  providerName: string;
  serviceStatus: string;
  principalStatus: string;
  held: boolean;
  ownerAccountId: string;
  ownerHandle: string | null;
  organizationKey: string;
  selectability: 'personal' | 'on_approval' | 'shared';
  deliveryMode: string;
  bindingId: string | null;
  deviceId: string | null;
  bindingState: BindingState;
  bindingGeneration: number | null;
  /** Owner-confirmed display alias (redacted/null for a different viewer). */
  displayAlias: string | null;
  /** Non-disclosing label safe for non-owner authorized readers. */
  visibleDeviceLabel: string | null;
  deviceFingerprintShort: string | null;
  workingLocation: string | null;
  advisoryDeviceName: string | null;
  reportedHostnames: string[];
  platform: string | null;
  clientVersion: string | null;
  installEpoch: number | null;
  enabledCapabilities: string[];
  adapterQualification: AdapterQualification;
  wakeRingState: 'on' | 'off' | 'not_supported' | null;
  availability: DeviceAvailability;
  reportingFreshness: ReportingFreshness;
  launchReadiness: LaunchReadiness;
  launchBlockers: string[];
  lastContactAt: string | null;
  lastReportAt: string | null;
  confirmedAt: string | null;
  conflictReason: string | null;
  staleReason: string | null;
  revokedReason: string | null;
  isUnboundLiveRegistration: boolean;
  isApiOnly: boolean;
  isViewerOwner: boolean;
}

export interface ConnectorDeviceInventoryResult {
  items: ConnectorDeviceInventoryEntry[];
  unboundRegistrations: ConnectorDeviceInventoryEntry[];
  summary: {
    total: number;
    published: number;
    draft: number;
    confirmed: number;
    unbound: number;
    readyToLaunch: number;
    reportingFresh: number;
    offline: number;
    conflicting: number;
    stale: number;
    lostOrRevoked: number;
  };
}

export interface DeliveryReceiptRecord {
  id: string;
  deliveryKind: 'test_event' | 'task_wake' | 'task_webhook';
  taskId: string | null;
  serviceId: string | null;
  connectorPrincipalId: string;
  targetDeviceId: string | null;
  bindingId: string | null;
  organizationKey: string;
  providerName: string;
  channel: DeliveryChannel;
  outcome: DeliveryOutcome;
  reasonCode: string | null;
  failoverAttempted: false;
  initiatedByPrincipalId: string | null;
  acknowledgedAt: string | null;
  createdAt: string;
}

function isoOrNull(value: unknown): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function parseCapabilities(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string' && v.length > 0);
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string' && v.length > 0);
    } catch {
      return [];
    }
  }
  return [];
}

function defaultVisibleLabel(state: BindingState): string | null {
  switch (state) {
    case 'confirmed':
      return 'Confirmed device (alias private)';
    case 'pending_confirmation':
      return 'Pending owner confirmation';
    case 'stale':
      return 'Stale binding (reinstall/expired)';
    case 'conflicting':
      return 'Conflicting device identity';
    case 'revoked':
      return 'Revoked device';
    case 'lost':
      return 'Lost device';
    case 'retired':
      return 'Retired device';
    case 'unknown':
    default:
      return null;
  }
}

export function projectInventoryEntryForViewer(
  raw: Omit<ConnectorDeviceInventoryEntry, 'isViewerOwner' | 'visibleDeviceLabel'> & {
    displayAlias: string | null;
    workingLocation: string | null;
    deviceFingerprintShort: string | null;
    advisoryDeviceName: string | null;
    reportedHostnames: string[];
    ownerHandle: string | null;
  },
  viewerAccountId: string | null,
): ConnectorDeviceInventoryEntry {
  const isOwner = Boolean(viewerAccountId && viewerAccountId.toLowerCase() === raw.ownerAccountId.toLowerCase());
  if (isOwner) {
    return {
      ...raw,
      visibleDeviceLabel: raw.displayAlias ?? defaultVisibleLabel(raw.bindingState),
      isViewerOwner: true,
    };
  }
  return {
    ...raw,
    // Strictly suppress personal identifiers & machine labels for non-owner viewers (C2).
    ownerHandle: null,
    displayAlias: null,
    visibleDeviceLabel: defaultVisibleLabel(raw.bindingState),
    deviceFingerprintShort: null,
    workingLocation: null,
    advisoryDeviceName: null,
    reportedHostnames: [],
    isViewerOwner: false,
  };
}

export class ConnectorDeviceBindingService {
  constructor(private readonly db: Pool = defaultPool) {}

  private mapInventoryRows(
    rows: any[],
    viewerAccountId: string | null,
    nowMs: number,
  ): ConnectorDeviceInventoryEntry[] {
    return rows.map((row) => {
      const bindingState: BindingState = row.binding_state
        ? (String(row.binding_state) as BindingState)
        : 'unknown';
      const rawAvailability: DeviceAvailability = row.device_availability
        ? (String(row.device_availability) as DeviceAvailability)
        : 'unknown';
      const availability: DeviceAvailability =
        bindingState === 'lost' || bindingState === 'revoked' || bindingState === 'retired' || row.device_lost_at || row.device_retired_at
          ? 'offline'
          : rawAvailability;

      const lastContactAt = isoOrNull(row.last_contact_at ?? row.principal_last_seen_at);
      const lastReportAt = isoOrNull(row.last_report_at ?? row.client_reported_at ?? row.principal_last_seen_at);
      const adapterQualification: AdapterQualification = row.adapter_qualification
        ? (String(row.adapter_qualification) as AdapterQualification)
        : 'manual_only';
      const activeCredentialCount = Number(row.active_credential_count ?? 0);
      const hasActiveCredential = activeCredentialCount > 0;
      const held = Boolean(row.is_held);
      const serviceStatus = row.service_status ? String(row.service_status) : 'draft';
      const principalStatus = String(row.principal_status ?? 'active');
      const activeTransports = Array.isArray(row.active_credential_transports)
        ? row.active_credential_transports.map(String)
        : [];
      const activeScopes = Array.isArray(row.active_credential_scopes)
        ? row.active_credential_scopes.map(String)
        : [];
      const isApiOnly = classifyApiOnlyConnector({
        activeCredentialCount,
        activeTransports,
        activeScopes,
        telemetryTier: row.service_telemetry_tier ? String(row.service_telemetry_tier) : 'none',
        deliveryMode: row.delivery_mode ? String(row.delivery_mode) : 'none',
      });

      const wakeRingState = row.wake_ring_state
        ? (String(row.wake_ring_state) as 'on' | 'off' | 'not_supported')
        : null;
      const readiness = computeDeviceReadiness({
        serviceStatus,
        principalStatus,
        held,
        hasActiveCredential,
        bindingState,
        availability,
        lastContactAt,
        lastReportAt,
        adapterQualification,
        wakeRingState,
        isApiOnly,
        nowMs,
      });

      const hasLiveSignal = hasActiveCredential || Boolean(row.principal_last_seen_at) || Boolean(row.client_reported_at);
      const isUnboundLiveRegistration =
        !isApiOnly
        && !(wakeRingState === 'not_supported' && bindingState === 'unknown')
        && serviceStatus !== 'retired'
        && principalStatus === 'active'
        && hasLiveSignal
        && bindingState !== 'confirmed'
        && bindingState !== 'lost'
        && bindingState !== 'retired';

      const fp = row.device_fingerprint_sha256 ? String(row.device_fingerprint_sha256) : null;
      const advisory = sanitizeReportedHostname(row.principal_device_name);
      const shareOs = row.share_os_hostname === undefined || row.share_os_hostname === null ? true : Boolean(row.share_os_hostname);
      const singleConfirmedDevice = bindingState === 'confirmed' && Boolean(fp) && !readiness.launchBlockers.includes('binding_conflicting');
      const reportedHostnames = shareOs && Array.isArray(row.reported_hostnames)
        ? resolveDistinctReportedHostnames(
            row.reported_hostnames.map((h: unknown) => ({ hostname: h })),
            { singleConfirmedDevice },
          )
        : [];

      const rawEntry = {
        serviceId: row.service_id ? String(row.service_id) : null,
        connectorPrincipalId: String(row.connector_principal_id),
        slug: String(row.service_slug ?? row.principal_handle),
        providerName: String(row.service_name ?? row.principal_display_name ?? row.principal_handle),
        serviceStatus,
        principalStatus,
        held,
        ownerAccountId: String(row.owner_account_id),
        ownerHandle: row.owner_handle ? String(row.owner_handle) : null,
        organizationKey: String(row.binding_org_key ?? row.service_org_key ?? 'default'),
        selectability: (row.selectability as 'personal' | 'on_approval' | 'shared') ?? 'personal',
        deliveryMode: String(row.delivery_mode ?? 'none'),
        bindingId: row.binding_id ? String(row.binding_id) : null,
        deviceId: row.device_id ? String(row.device_id) : null,
        bindingState,
        bindingGeneration: row.binding_generation !== null && row.binding_generation !== undefined
          ? Number(row.binding_generation)
          : null,
        displayAlias: row.display_alias ? String(row.display_alias) : null,
        deviceFingerprintShort: fp ? fp.slice(0, 12) : null,
        workingLocation: row.working_location ? String(row.working_location) : null,
        advisoryDeviceName: advisory,
        reportedHostnames,
        platform: row.platform ? String(row.platform) : (row.client_platform ? String(row.client_platform) : null),
        clientVersion: row.client_version ? String(row.client_version) : (row.client_installed_version ? String(row.client_installed_version) : null),
        installEpoch: row.install_epoch !== null && row.install_epoch !== undefined ? Number(row.install_epoch) : null,
        enabledCapabilities: parseCapabilities(row.enabled_capabilities),
        adapterQualification,
        wakeRingState,
        availability,
        reportingFreshness: readiness.reportingFreshness,
        launchReadiness: readiness.launchReadiness,
        launchBlockers: readiness.launchBlockers,
        lastContactAt,
        lastReportAt,
        confirmedAt: isoOrNull(row.confirmed_at),
        conflictReason: row.conflict_reason ? String(row.conflict_reason) : null,
        staleReason: row.stale_reason ? String(row.stale_reason) : null,
        revokedReason: row.revoked_reason ? String(row.revoked_reason) : null,
        isUnboundLiveRegistration,
        isApiOnly,
      };
      return projectInventoryEntryForViewer(rawEntry, viewerAccountId);
    });
  }

  /**
   * Per-account, per-organization inventory of connector registrations
   * (including BOTH published and draft) plus unbound live registrations.
   */
  async listInventory(filters: {
    viewerAccountId: string | null;
    accountId?: string;
    organizationKey?: string;
    includeDraft?: boolean;
    includeRetired?: boolean;
    connectorPrincipalId?: string;
    serviceIds?: string[];
  }): Promise<ConnectorDeviceInventoryResult> {
    const clauses: string[] = [`p.kind = 'service'`, `p.parent_principal_id IS NOT NULL`];
    const params: unknown[] = [];

    if (filters.accountId) {
      params.push(filters.accountId);
      clauses.push(`p.parent_principal_id = $${params.length}`);
    }
    if (filters.serviceIds) {
      if (filters.serviceIds.length === 0) {
        return {
          items: [],
          unboundRegistrations: [],
          summary: {
            total: 0, published: 0, draft: 0, confirmed: 0, unbound: 0,
            readyToLaunch: 0, reportingFresh: 0, offline: 0, conflicting: 0, stale: 0, lostOrRevoked: 0,
          },
        };
      }
      params.push(filters.serviceIds);
      clauses.push(`s.id = ANY($${params.length}::uuid[])`);
    }
    if (filters.connectorPrincipalId) {
      if (!UUID_RE.test(filters.connectorPrincipalId)) {
        return {
          items: [],
          unboundRegistrations: [],
          summary: {
            total: 0, published: 0, draft: 0, confirmed: 0, unbound: 0,
            readyToLaunch: 0, reportingFresh: 0, offline: 0, conflicting: 0, stale: 0, lostOrRevoked: 0,
          },
        };
      }
      params.push(filters.connectorPrincipalId);
      clauses.push(`(p.id = $${params.length} OR s.id = $${params.length})`);
    }
    if (!filters.includeRetired) {
      clauses.push(`(s.status IS NULL OR s.status <> 'retired')`);
    }
    if (filters.includeDraft === false) {
      clauses.push(`s.status = 'published'`);
    }
    if (filters.organizationKey) {
      const org = normalizeOrganizationKey(filters.organizationKey);
      params.push(org);
      clauses.push(`lower(COALESCE(cdb.organization_key, s.organization_key, 'default')) = $${params.length}`);
    }

    clauses.push(`(s.kind IN ('connector', 'gateway') OR (s.id IS NULL AND p.source_tag LIKE 'oauth:%'))`);

    const sql = `
      SELECT p.id AS connector_principal_id,
             p.handle AS principal_handle,
             p.display_name AS principal_display_name,
             p.status AS principal_status,
             p.last_seen_at AS principal_last_seen_at,
             p.device_name AS principal_device_name,
             p.share_os_hostname,
             p.parent_principal_id AS owner_account_id,
             acct.handle AS owner_handle,
             s.id AS service_id,
             s.slug AS service_slug,
             s.name AS service_name,
             s.status AS service_status,
             s.delivery_mode,
             s.telemetry_tier AS service_telemetry_tier,
             s.selectability,
             s.organization_key AS service_org_key,
             cdb.id AS binding_id,
             cdb.device_id,
             cdb.organization_key AS binding_org_key,
             cdb.binding_state,
             cdb.binding_generation,
             cdb.confirmed_at,
             cdb.enabled_capabilities,
             cdb.adapter_qualification,
             cdb.working_location,
             cdb.conflict_reason,
             cdb.stale_reason,
             cdb.revoked_reason,
             cd.device_fingerprint_sha256,
             cd.display_alias,
             cd.platform,
             cd.client_version,
             cd.install_epoch,
             cd.availability AS device_availability,
             cd.last_contact_at,
             cd.last_report_at,
             cd.lost_at AS device_lost_at,
             cd.retired_at AS device_retired_at,
             EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = p.id) AS is_held,
             (
               SELECT COUNT(*)::int
                 FROM principal_credentials pc
                WHERE pc.principal_id = p.id
                  AND pc.credential_type NOT IN ('password', 'obo_token')
                  AND pc.revoked_at IS NULL
                  AND (pc.expires_at IS NULL OR pc.expires_at > NOW())
             ) AS active_credential_count,
             (
               SELECT COALESCE(array_agg(DISTINCT pc.transport::text ORDER BY pc.transport::text), '{}'::text[])
                 FROM principal_credentials pc
                WHERE pc.principal_id = p.id
                  AND pc.credential_type NOT IN ('password', 'obo_token')
                  AND pc.revoked_at IS NULL
                  AND (pc.expires_at IS NULL OR pc.expires_at > NOW())
             ) AS active_credential_transports,
             (
               SELECT COALESCE(array_agg(DISTINCT sc ORDER BY sc), '{}'::text[])
                 FROM principal_credentials pc,
                      LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(pc.scopes) = 'array' THEN pc.scopes ELSE '[]'::jsonb END) AS sc
                WHERE pc.principal_id = p.id
                  AND pc.credential_type NOT IN ('password', 'obo_token')
                  AND pc.revoked_at IS NULL
                  AND (pc.expires_at IS NULL OR pc.expires_at > NOW())
             ) AS active_credential_scopes,
             (
               SELECT MAX(ccc.reported_at)
                 FROM connector_client_components ccc
                WHERE ccc.connector_principal_id = p.id
             ) AS client_reported_at,
             (
               SELECT ccc.installed_version
                 FROM connector_client_components ccc
                WHERE ccc.connector_principal_id = p.id
                ORDER BY ccc.reported_at DESC
                LIMIT 1
             ) AS client_installed_version,
             (
               SELECT ccc.platform
                 FROM connector_client_components ccc
                WHERE ccc.connector_principal_id = p.id
                ORDER BY ccc.reported_at DESC
                LIMIT 1
             ) AS client_platform,
             (
               SELECT ccc.state
                 FROM connector_client_components ccc
                WHERE ccc.connector_principal_id = p.id
                  AND ccc.component = 'wakeRing'
                LIMIT 1
             ) AS wake_ring_state
        FROM principals p
        JOIN principals acct ON acct.id = p.parent_principal_id
        LEFT JOIN services s ON s.principal_id = p.id
        LEFT JOIN LATERAL (
          SELECT *
            FROM connector_device_bindings b
           WHERE b.connector_principal_id = p.id
           ORDER BY
             CASE WHEN b.binding_state IN ('confirmed', 'pending_confirmation', 'stale', 'conflicting') AND b.revoked_at IS NULL THEN 0 ELSE 1 END,
             b.updated_at DESC,
             b.created_at DESC
           LIMIT 1
        ) cdb ON TRUE
        LEFT JOIN connector_devices cd ON cd.id = cdb.device_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY COALESCE(cdb.organization_key, s.organization_key, 'default') ASC,
                COALESCE(s.name, p.display_name, p.handle) ASC,
                p.id ASC`;

    const res = await this.db.query(sql, params);
    const items = this.mapInventoryRows(res.rows, filters.viewerAccountId, Date.now());
    const unboundRegistrations = items.filter((item) => item.isUnboundLiveRegistration);

    return {
      items,
      unboundRegistrations,
      summary: {
        total: items.length,
        published: items.filter((i) => i.serviceStatus === 'published').length,
        draft: items.filter((i) => i.serviceStatus === 'draft').length,
        confirmed: items.filter((i) => i.bindingState === 'confirmed').length,
        unbound: unboundRegistrations.length,
        readyToLaunch: items.filter((i) => i.launchReadiness === 'ready').length,
        reportingFresh: items.filter((i) => i.reportingFreshness === 'fresh').length,
        offline: items.filter((i) => i.availability === 'offline').length,
        conflicting: items.filter((i) => i.bindingState === 'conflicting').length,
        stale: items.filter((i) => i.bindingState === 'stale').length,
        lostOrRevoked: items.filter((i) => i.bindingState === 'lost' || i.bindingState === 'revoked').length,
      },
    };
  }

  private async lockOwnedConnector(
    client: Queryable,
    connectorIdOrServiceId: string,
    ownerAccountId: string,
  ): Promise<{
    connectorPrincipalId: string;
    serviceId: string | null;
    providerName: string;
    serviceStatus: string;
    organizationKey: string;
    ownerAccountId: string;
    deliveryMode: string;
  }> {
    if (!UUID_RE.test(connectorIdOrServiceId)) {
      throw new ConnectorDeviceBindingError(400, 'INVALID_CONNECTOR_ID', 'connector id must be a UUID');
    }
    const res = await client.query(
      `SELECT p.id AS connector_principal_id,
              p.handle AS principal_handle,
              p.display_name AS principal_display_name,
              p.status AS principal_status,
              p.parent_principal_id AS owner_account_id,
              s.id AS service_id,
              s.name AS service_name,
              s.status AS service_status,
              s.delivery_mode,
              s.organization_key,
              EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = p.id) AS is_held
         FROM principals p
         LEFT JOIN services s ON s.principal_id = p.id
        WHERE (p.id = $1 OR s.id = $1)
          AND p.kind = 'service'
        LIMIT 1`,
      [connectorIdOrServiceId],
    );
    const row = res.rows[0];
    if (!row || String(row.owner_account_id ?? '').toLowerCase() !== ownerAccountId.toLowerCase()) {
      throw new ConnectorDeviceBindingError(404, 'CONNECTOR_NOT_FOUND', 'Connector registration not found');
    }
    if (Boolean(row.is_held)) {
      throw new ConnectorDeviceBindingError(409, 'CONNECTOR_HELD', 'Connector is currently held');
    }
    if (String(row.principal_status) !== 'active') {
      throw new ConnectorDeviceBindingError(409, 'CONNECTOR_INACTIVE', 'Connector principal is not active');
    }
    return {
      connectorPrincipalId: String(row.connector_principal_id),
      serviceId: row.service_id ? String(row.service_id) : null,
      providerName: String(row.service_name ?? row.principal_display_name ?? row.principal_handle),
      serviceStatus: row.service_status ? String(row.service_status) : 'draft',
      organizationKey: String(row.organization_key ?? 'default'),
      ownerAccountId: String(row.owner_account_id),
      deliveryMode: String(row.delivery_mode ?? 'none'),
    };
  }

  /**
   * Pairs a connector registration to a verified device identity.
   * Requires explicit owner confirmation unless `confirmImmediately === true`
   * is explicitly passed by an authenticated stored owner login session.
   */
  async pairDevice(
    client: Queryable,
    input: {
      connectorId: string;
      ownerAccountId: string;
      organizationKey?: unknown;
      deviceFingerprintSha256: unknown;
      devicePublicKeySha256?: unknown;
      displayAlias: unknown;
      platform?: unknown;
      clientVersion?: unknown;
      workingLocation?: unknown;
      enabledCapabilities?: unknown;
      adapterQualification?: unknown;
      availability?: DeviceAvailability;
      confirmImmediately?: boolean;
      replaceExisting?: boolean;
      actor: AuditActor;
    },
  ): Promise<{ bindingId: string; deviceId: string; bindingState: BindingState; organizationKey: string }> {
    const conn = await this.lockOwnedConnector(client, input.connectorId, input.ownerAccountId);
    const orgKey = input.organizationKey !== undefined ? normalizeOrganizationKey(input.organizationKey) : conn.organizationKey;
    const fp = normalizeSha256Hex(input.deviceFingerprintSha256, 'deviceFingerprintSha256', true)!;
    const pk = normalizeSha256Hex(input.devicePublicKeySha256, 'devicePublicKeySha256', false);
    const alias = normalizeDisplayAlias(input.displayAlias);
    const workingLocation = normalizeWorkingLocation(input.workingLocation);
    const capabilities = normalizeCapabilities(input.enabledCapabilities);
    const qualification = normalizeAdapterQualification(input.adapterQualification);
    const availability: DeviceAvailability = input.availability === 'online' || input.availability === 'offline'
      ? input.availability
      : 'unknown';
    const platform = typeof input.platform === 'string' ? input.platform.trim().slice(0, 64) || null : null;
    const clientVersion = typeof input.clientVersion === 'string' ? input.clientVersion.trim().slice(0, 64) || null : null;

    const existingDeviceRes = await client.query(
      `SELECT id, lost_at, retired_at
         FROM connector_devices
        WHERE owner_account_id = $1 AND lower(organization_key) = lower($2) AND device_fingerprint_sha256 = $3 AND retired_at IS NULL
        LIMIT 1`,
      [conn.ownerAccountId, orgKey, fp],
    );
    let deviceId: string;
    if (existingDeviceRes.rows[0]) {
      if (existingDeviceRes.rows[0].lost_at) {
        throw new ConnectorDeviceBindingError(409, 'DEVICE_LOST', 'This device was marked lost and cannot be re-paired; rotate or register replacement hardware');
      }
      deviceId = String(existingDeviceRes.rows[0].id);
      await client.query(
        `UPDATE connector_devices
            SET display_alias = $2,
                device_public_key_sha256 = COALESCE($3, device_public_key_sha256),
                platform = COALESCE($4, platform),
                client_version = COALESCE($5, client_version),
                availability = CASE WHEN $6 = 'unknown' THEN availability ELSE $6 END,
                last_contact_at = CASE WHEN $6 = 'online' THEN NOW() ELSE last_contact_at END,
                updated_at = NOW()
          WHERE id = $1`,
        [deviceId, alias, pk, platform, clientVersion, availability],
      );
    } else {
      const insertedDev = await client.query(
        `INSERT INTO connector_devices (
           owner_account_id, organization_key, device_fingerprint_sha256, device_public_key_sha256,
           display_alias, platform, client_version, availability, last_contact_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id`,
        [
          conn.ownerAccountId,
          orgKey,
          fp,
          pk,
          alias,
          platform,
          clientVersion,
          availability,
          availability === 'online' ? new Date().toISOString() : null,
        ],
      );
      deviceId = String(insertedDev.rows[0].id);
    }

    const activeBindingRes = await client.query(
      `SELECT id, device_id, binding_state, binding_generation
         FROM connector_device_bindings
        WHERE connector_principal_id = $1
          AND binding_state IN ('confirmed', 'pending_confirmation', 'stale', 'conflicting')
          AND revoked_at IS NULL
        LIMIT 1`,
      [conn.connectorPrincipalId],
    );
    const activeBinding = activeBindingRes.rows[0];
    let nextGen = 1;
    if (activeBinding) {
      if (String(activeBinding.binding_state) === 'confirmed' && String(activeBinding.device_id) !== deviceId && !input.replaceExisting) {
        throw new ConnectorDeviceBindingError(
          409,
          'BINDING_ALREADY_CONFIRMED_USE_REPAIR',
          'Connector already has a confirmed device binding; use repair or explicit replacement',
        );
      }
      nextGen = Number(activeBinding.binding_generation ?? 1) + 1;
      await client.query(
        `UPDATE connector_device_bindings
            SET binding_state = 'revoked',
                revoked_at = NOW(),
                revoked_reason = 'superseded_by_pairing',
                updated_at = NOW()
          WHERE id = $1`,
        [activeBinding.id],
      );
    }

    const nextState: BindingState = input.confirmImmediately ? 'confirmed' : 'pending_confirmation';
    const insertedBinding = await client.query(
      `INSERT INTO connector_device_bindings (
         service_id, connector_principal_id, device_id, owner_account_id, organization_key,
         binding_state, confirmed_at, confirmed_by_principal_id, binding_generation,
         enabled_capabilities, adapter_qualification, working_location
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)
       RETURNING id`,
      [
        conn.serviceId,
        conn.connectorPrincipalId,
        deviceId,
        conn.ownerAccountId,
        orgKey,
        nextState,
        nextState === 'confirmed' ? new Date().toISOString() : null,
        nextState === 'confirmed' ? input.ownerAccountId : null,
        nextGen,
        JSON.stringify(capabilities),
        qualification,
        workingLocation,
      ],
    );
    const bindingId = String(insertedBinding.rows[0].id);

    if (activeBinding) {
      await client.query(
        `UPDATE connector_device_bindings SET replaced_by_binding_id = $2 WHERE id = $1`,
        [activeBinding.id, bindingId],
      );
    }
    if (conn.serviceId && orgKey !== conn.organizationKey) {
      await client.query(`UPDATE services SET organization_key = $2 WHERE id = $1`, [conn.serviceId, orgKey]);
    }

    await auditService.record(
      {
        action: nextState === 'confirmed' ? 'connector.device.confirmed' : 'connector.device.paired',
        actor: input.actor,
        resourceType: 'connector_device_binding',
        resourceId: bindingId,
        outcome: 'success',
        metadata: {
          connectorPrincipalId: conn.connectorPrincipalId,
          deviceId,
          organizationKey: orgKey,
          bindingState: nextState,
        },
      },
      client as unknown as PoolClient,
    );

    return { bindingId, deviceId, bindingState: nextState, organizationKey: orgKey };
  }

  private async lockActiveBinding(
    client: Queryable,
    connectorId: string,
    bindingId: string,
    ownerAccountId: string,
  ): Promise<{ conn: Awaited<ReturnType<ConnectorDeviceBindingService['lockOwnedConnector']>>; binding: any }> {
    const conn = await this.lockOwnedConnector(client, connectorId, ownerAccountId);
    if (!UUID_RE.test(bindingId)) {
      throw new ConnectorDeviceBindingError(400, 'INVALID_BINDING_ID', 'bindingId must be a UUID');
    }
    const res = await client.query(
      `SELECT b.*, d.device_fingerprint_sha256, d.device_public_key_sha256, d.display_alias,
              d.install_epoch, d.lost_at, d.retired_at
         FROM connector_device_bindings b
         LEFT JOIN connector_devices d ON d.id = b.device_id
        WHERE b.id = $1 AND b.connector_principal_id = $2
        LIMIT 1`,
      [bindingId, conn.connectorPrincipalId],
    );
    const binding = res.rows[0];
    if (!binding) {
      throw new ConnectorDeviceBindingError(404, 'BINDING_NOT_FOUND', 'Device binding not found');
    }
    return { conn, binding };
  }

  async confirmBinding(
    client: Queryable,
    input: {
      connectorId: string;
      bindingId: string;
      ownerAccountId: string;
      displayAlias?: unknown;
      workingLocation?: unknown;
      enabledCapabilities?: unknown;
      adapterQualification?: unknown;
      actor: AuditActor;
    },
  ): Promise<{ bindingId: string; deviceId: string; bindingState: 'confirmed' }> {
    const { conn, binding } = await this.lockActiveBinding(client, input.connectorId, input.bindingId, input.ownerAccountId);
    const curState = String(binding.binding_state) as BindingState;
    if (curState === 'lost' || curState === 'revoked' || curState === 'retired' || binding.lost_at || binding.retired_at) {
      throw new ConnectorDeviceBindingError(409, `DEVICE_${curState.toUpperCase()}`, `Cannot confirm a ${curState} device binding`);
    }
    if (!binding.device_id) {
      throw new ConnectorDeviceBindingError(409, 'DEVICE_UNKNOWN', 'Cannot confirm an unknown binding without a verified device');
    }

    if (input.displayAlias !== undefined) {
      const alias = normalizeDisplayAlias(input.displayAlias);
      await client.query(`UPDATE connector_devices SET display_alias = $2, updated_at = NOW() WHERE id = $1`, [binding.device_id, alias]);
    }
    const workingLoc = input.workingLocation !== undefined
      ? normalizeWorkingLocation(input.workingLocation)
      : (binding.working_location ? String(binding.working_location) : null);
    const capabilities = input.enabledCapabilities !== undefined
      ? normalizeCapabilities(input.enabledCapabilities)
      : parseCapabilities(binding.enabled_capabilities);
    const qualification = input.adapterQualification !== undefined
      ? normalizeAdapterQualification(input.adapterQualification)
      : (String(binding.adapter_qualification ?? 'manual_only') as AdapterQualification);

    await client.query(
      `UPDATE connector_device_bindings
          SET binding_state = 'confirmed',
              confirmed_at = COALESCE(confirmed_at, NOW()),
              confirmed_by_principal_id = $2,
              working_location = $3,
              enabled_capabilities = $4::jsonb,
              adapter_qualification = $5,
              conflict_reason = NULL,
              stale_reason = NULL,
              updated_at = NOW()
        WHERE id = $1`,
      [binding.id, input.ownerAccountId, workingLoc, JSON.stringify(capabilities), qualification],
    );

    await auditService.record(
      {
        action: 'connector.device.confirmed',
        actor: input.actor,
        resourceType: 'connector_device_binding',
        resourceId: String(binding.id),
        outcome: 'success',
        metadata: { connectorPrincipalId: conn.connectorPrincipalId, deviceId: String(binding.device_id) },
      },
      client as unknown as PoolClient,
    );

    return { bindingId: String(binding.id), deviceId: String(binding.device_id), bindingState: 'confirmed' };
  }

  async renameDevice(
    client: Queryable,
    input: {
      connectorId: string;
      bindingId: string;
      ownerAccountId: string;
      displayAlias: unknown;
      workingLocation?: unknown;
      actor: AuditActor;
    },
  ): Promise<{ bindingId: string; deviceId: string; displayAlias: string; workingLocation: string | null }> {
    const { conn, binding } = await this.lockActiveBinding(client, input.connectorId, input.bindingId, input.ownerAccountId);
    if (!binding.device_id) {
      throw new ConnectorDeviceBindingError(409, 'DEVICE_UNKNOWN', 'Binding has no verified device');
    }
    const alias = normalizeDisplayAlias(input.displayAlias);
    await client.query(`UPDATE connector_devices SET display_alias = $2, updated_at = NOW() WHERE id = $1`, [binding.device_id, alias]);

    let nextLoc = binding.working_location ? String(binding.working_location) : null;
    if (input.workingLocation !== undefined) {
      nextLoc = normalizeWorkingLocation(input.workingLocation);
      await client.query(`UPDATE connector_device_bindings SET working_location = $2, updated_at = NOW() WHERE id = $1`, [binding.id, nextLoc]);
    }

    await auditService.record(
      {
        action: 'connector.device.renamed',
        actor: input.actor,
        resourceType: 'connector_device_binding',
        resourceId: String(binding.id),
        outcome: 'success',
        metadata: { connectorPrincipalId: conn.connectorPrincipalId, deviceId: String(binding.device_id) },
      },
      client as unknown as PoolClient,
    );
    return { bindingId: String(binding.id), deviceId: String(binding.device_id), displayAlias: alias, workingLocation: nextLoc };
  }

  /**
   * Moves a connector device binding across organizations and/or transfers
   * ownership to another human account. Any account transfer or org move
   * invalidates the previous confirmation and requires explicit confirmation
   * under the target owner/org before work can route again.
   */
  async moveBinding(
    client: Queryable,
    input: {
      connectorId: string;
      bindingId: string;
      ownerAccountId: string;
      targetOrganizationKey?: unknown;
      targetOwnerAccountId?: string;
      actor: AuditActor;
    },
  ): Promise<{
    previousBindingId: string;
    newBindingId: string;
    newDeviceId: string;
    ownerAccountId: string;
    organizationKey: string;
    bindingState: 'pending_confirmation';
  }> {
    const { conn, binding } = await this.lockActiveBinding(client, input.connectorId, input.bindingId, input.ownerAccountId);
    if (!binding.device_id || !binding.device_fingerprint_sha256) {
      throw new ConnectorDeviceBindingError(409, 'DEVICE_UNKNOWN', 'Cannot move an unbound registration');
    }
    if (String(binding.binding_state) === 'lost' || binding.lost_at) {
      throw new ConnectorDeviceBindingError(409, 'DEVICE_LOST', 'Lost device cannot be moved');
    }

    const nextOrg = input.targetOrganizationKey !== undefined
      ? normalizeOrganizationKey(input.targetOrganizationKey)
      : String(binding.organization_key);
    let nextOwner = conn.ownerAccountId;
    if (input.targetOwnerAccountId && input.targetOwnerAccountId !== conn.ownerAccountId) {
      if (!UUID_RE.test(input.targetOwnerAccountId)) {
        throw new ConnectorDeviceBindingError(422, 'INVALID_TARGET_OWNER', 'targetOwnerAccountId must be a UUID');
      }
      const targetAcct = await client.query(
        `SELECT id, kind, status FROM principals WHERE id = $1 LIMIT 1`,
        [input.targetOwnerAccountId],
      );
      if (!targetAcct.rows[0] || String(targetAcct.rows[0].kind) !== 'human' || String(targetAcct.rows[0].status) !== 'active') {
        throw new ConnectorDeviceBindingError(404, 'TARGET_ACCOUNT_NOT_FOUND', 'Target human account not found or inactive');
      }
      nextOwner = String(targetAcct.rows[0].id);
    }

    const reason = nextOwner !== conn.ownerAccountId ? 'ownership_transfer' : 'organization_move';
    await client.query(
      `UPDATE connector_device_bindings
          SET binding_state = 'revoked',
              revoked_at = NOW(),
              revoked_reason = $2,
              updated_at = NOW()
        WHERE id = $1`,
      [binding.id, reason],
    );

    // Ensure a scoped device row exists for (nextOwner, nextOrg, fingerprint).
    const devRes = await client.query(
      `SELECT id FROM connector_devices
        WHERE owner_account_id = $1 AND lower(organization_key) = lower($2) AND device_fingerprint_sha256 = $3 AND retired_at IS NULL
        LIMIT 1`,
      [nextOwner, nextOrg, binding.device_fingerprint_sha256],
    );
    let nextDeviceId: string;
    if (devRes.rows[0]) {
      nextDeviceId = String(devRes.rows[0].id);
    } else {
      const inserted = await client.query(
        `INSERT INTO connector_devices (
           owner_account_id, organization_key, device_fingerprint_sha256, device_public_key_sha256,
           display_alias, availability
         ) VALUES ($1, $2, $3, $4, $5, 'unknown')
         RETURNING id`,
        [
          nextOwner,
          nextOrg,
          binding.device_fingerprint_sha256,
          binding.device_public_key_sha256 ?? null,
          nextOwner !== conn.ownerAccountId ? 'Transferred device (pending confirm)' : String(binding.display_alias ?? 'Moved device'),
        ],
      );
      nextDeviceId = String(inserted.rows[0].id);
    }

    if (nextOwner !== conn.ownerAccountId) {
      await client.query(
        `UPDATE principals SET parent_principal_id = $2, owner_control_account_id = $2 WHERE id = $1`,
        [conn.connectorPrincipalId, nextOwner],
      );
      await client.query(
        `UPDATE principal_credentials
            SET revoked_at = COALESCE(revoked_at, NOW())
          WHERE principal_id = $1
            AND credential_type NOT IN ('password', 'obo_token')
            AND revoked_at IS NULL`,
        [conn.connectorPrincipalId],
      );
    }
    if (conn.serviceId) {
      await client.query(`UPDATE services SET organization_key = $2 WHERE id = $1`, [conn.serviceId, nextOrg]);
    }

    const insertedBinding = await client.query(
      `INSERT INTO connector_device_bindings (
         service_id, connector_principal_id, device_id, owner_account_id, organization_key,
         binding_state, binding_generation, enabled_capabilities, adapter_qualification, working_location
       ) VALUES ($1, $2, $3, $4, $5, 'pending_confirmation', $6, $7::jsonb, $8, $9)
       RETURNING id`,
      [
        conn.serviceId,
        conn.connectorPrincipalId,
        nextDeviceId,
        nextOwner,
        nextOrg,
        Number(binding.binding_generation ?? 1) + 1,
        JSON.stringify(parseCapabilities(binding.enabled_capabilities)),
        String(binding.adapter_qualification ?? 'manual_only'),
        nextOwner !== conn.ownerAccountId ? null : (binding.working_location ?? null),
      ],
    );
    const newBindingId = String(insertedBinding.rows[0].id);
    await client.query(`UPDATE connector_device_bindings SET replaced_by_binding_id = $2 WHERE id = $1`, [binding.id, newBindingId]);

    await auditService.record(
      {
        action: 'connector.device.moved',
        actor: input.actor,
        resourceType: 'connector_device_binding',
        resourceId: newBindingId,
        outcome: 'success',
        metadata: {
          previousBindingId: String(binding.id),
          connectorPrincipalId: conn.connectorPrincipalId,
          previousOwnerAccountId: conn.ownerAccountId,
          newOwnerAccountId: nextOwner,
          previousOrganizationKey: String(binding.organization_key),
          newOrganizationKey: nextOrg,
          reason,
        },
      },
      client as unknown as PoolClient,
    );

    return {
      previousBindingId: String(binding.id),
      newBindingId,
      newDeviceId: nextDeviceId,
      ownerAccountId: nextOwner,
      organizationKey: nextOrg,
      bindingState: 'pending_confirmation',
    };
  }

  async repairBinding(
    client: Queryable,
    input: {
      connectorId: string;
      bindingId: string;
      ownerAccountId: string;
      deviceFingerprintSha256?: unknown;
      devicePublicKeySha256?: unknown;
      displayAlias?: unknown;
      confirmImmediately?: boolean;
      actor: AuditActor;
    },
  ): Promise<{ bindingId: string; deviceId: string; bindingState: BindingState }> {
    const { conn, binding } = await this.lockActiveBinding(client, input.connectorId, input.bindingId, input.ownerAccountId);
    const curState = String(binding.binding_state) as BindingState;
    if (curState === 'lost' || binding.lost_at) {
      throw new ConnectorDeviceBindingError(409, 'DEVICE_LOST', 'Lost devices cannot be repaired in place');
    }

    if (input.deviceFingerprintSha256 !== undefined) {
      return this.pairDevice(client, {
        connectorId: conn.connectorPrincipalId,
        ownerAccountId: input.ownerAccountId,
        organizationKey: binding.organization_key,
        deviceFingerprintSha256: input.deviceFingerprintSha256,
        devicePublicKeySha256: input.devicePublicKeySha256,
        displayAlias: input.displayAlias ?? binding.display_alias ?? 'Repaired device',
        enabledCapabilities: parseCapabilities(binding.enabled_capabilities),
        adapterQualification: binding.adapter_qualification,
        workingLocation: binding.working_location,
        confirmImmediately: input.confirmImmediately ?? true,
        replaceExisting: true,
        actor: input.actor,
      });
    }

    if (!binding.device_id) {
      throw new ConnectorDeviceBindingError(
        409,
        'DEVICE_UNKNOWN',
        'Provide a verified device fingerprint to repair a binding whose device is unknown',
      );
    }

    const nextState: BindingState = input.confirmImmediately === false ? 'pending_confirmation' : 'confirmed';
    await client.query(
      `UPDATE connector_device_bindings
          SET binding_state = $2,
              binding_generation = binding_generation + 1,
              confirmed_at = CASE WHEN $2 = 'confirmed' THEN NOW() ELSE NULL END,
              confirmed_by_principal_id = CASE WHEN $2 = 'confirmed' THEN $3 ELSE NULL END,
              conflict_reason = NULL,
              stale_reason = NULL,
              updated_at = NOW()
        WHERE id = $1`,
      [binding.id, nextState, input.ownerAccountId],
    );

    await auditService.record(
      {
        action: 'connector.device.repaired',
        actor: input.actor,
        resourceType: 'connector_device_binding',
        resourceId: String(binding.id),
        outcome: 'success',
        metadata: { connectorPrincipalId: conn.connectorPrincipalId, bindingState: nextState },
      },
      client as unknown as PoolClient,
    );

    return { bindingId: String(binding.id), deviceId: String(binding.device_id), bindingState: nextState };
  }

  async rotateDeviceKey(
    client: Queryable,
    input: {
      connectorId: string;
      bindingId: string;
      ownerAccountId: string;
      newPublicKeySha256: unknown;
      incrementInstallEpoch?: boolean;
      actor: AuditActor;
    },
  ): Promise<{ bindingId: string; deviceId: string; bindingGeneration: number; installEpoch: number }> {
    const { conn, binding } = await this.lockActiveBinding(client, input.connectorId, input.bindingId, input.ownerAccountId);
    if (!binding.device_id) {
      throw new ConnectorDeviceBindingError(409, 'DEVICE_UNKNOWN', 'Cannot rotate keys without a bound device');
    }
    if (String(binding.binding_state) === 'lost' || String(binding.binding_state) === 'revoked' || binding.lost_at) {
      throw new ConnectorDeviceBindingError(409, 'DEVICE_NOT_ACTIVE', 'Cannot rotate keys on a lost or revoked binding');
    }
    const newPk = normalizeSha256Hex(input.newPublicKeySha256, 'newPublicKeySha256', true)!;
    const epochBump = input.incrementInstallEpoch === false ? 0 : 1;

    const devUpd = await client.query(
      `UPDATE connector_devices
          SET device_public_key_sha256 = $2,
              install_epoch = install_epoch + $3,
              updated_at = NOW()
        WHERE id = $1
        RETURNING install_epoch`,
      [binding.device_id, newPk, epochBump],
    );
    const bindUpd = await client.query(
      `UPDATE connector_device_bindings
          SET binding_generation = binding_generation + 1,
              updated_at = NOW()
        WHERE id = $1
        RETURNING binding_generation`,
      [binding.id],
    );

    await auditService.record(
      {
        action: 'connector.device.rotated',
        actor: input.actor,
        resourceType: 'connector_device_binding',
        resourceId: String(binding.id),
        outcome: 'success',
        metadata: {
          connectorPrincipalId: conn.connectorPrincipalId,
          deviceId: String(binding.device_id),
          bindingGeneration: Number(bindUpd.rows[0].binding_generation),
          installEpoch: Number(devUpd.rows[0].install_epoch),
        },
      },
      client as unknown as PoolClient,
    );

    return {
      bindingId: String(binding.id),
      deviceId: String(binding.device_id),
      bindingGeneration: Number(bindUpd.rows[0].binding_generation),
      installEpoch: Number(devUpd.rows[0].install_epoch),
    };
  }

  async retireBinding(
    client: Queryable,
    input: {
      connectorId: string;
      bindingId: string;
      ownerAccountId: string;
      actor: AuditActor;
    },
  ): Promise<{ bindingId: string; deviceId: string | null; bindingState: 'retired' }> {
    const { conn, binding } = await this.lockActiveBinding(client, input.connectorId, input.bindingId, input.ownerAccountId);
    await client.query(
      `UPDATE connector_device_bindings
          SET binding_state = 'retired',
              revoked_at = COALESCE(revoked_at, NOW()),
              revoked_reason = 'retired',
              updated_at = NOW()
        WHERE id = $1`,
      [binding.id],
    );
    if (binding.device_id) {
      const remaining = await client.query(
        `SELECT 1 FROM connector_device_bindings
          WHERE device_id = $1 AND id <> $2 AND binding_state IN ('confirmed', 'pending_confirmation', 'stale', 'conflicting') AND revoked_at IS NULL
          LIMIT 1`,
        [binding.device_id, binding.id],
      );
      if (remaining.rows.length === 0) {
        await client.query(
          `UPDATE connector_devices SET retired_at = NOW(), availability = 'offline', updated_at = NOW() WHERE id = $1`,
          [binding.device_id],
        );
      }
    }

    await auditService.record(
      {
        action: 'connector.device.retired',
        actor: input.actor,
        resourceType: 'connector_device_binding',
        resourceId: String(binding.id),
        outcome: 'success',
        metadata: { connectorPrincipalId: conn.connectorPrincipalId, deviceId: binding.device_id ? String(binding.device_id) : null },
      },
      client as unknown as PoolClient,
    );
    return { bindingId: String(binding.id), deviceId: binding.device_id ? String(binding.device_id) : null, bindingState: 'retired' };
  }

  /**
   * Marks a device lost: revokes all active bindings referencing that device,
   * revokes active credentials on affected connectors, and blocks all future
   * contact & delivery.
   */
  async reportDeviceLost(
    client: Queryable,
    input: {
      connectorId: string;
      bindingId: string;
      ownerAccountId: string;
      reason?: string;
      actor: AuditActor;
    },
  ): Promise<{ bindingId: string; deviceId: string; bindingState: 'lost'; revokedCredentials: number }> {
    const { conn, binding } = await this.lockActiveBinding(client, input.connectorId, input.bindingId, input.ownerAccountId);
    if (!binding.device_id) {
      throw new ConnectorDeviceBindingError(409, 'DEVICE_UNKNOWN', 'No device attached to this binding');
    }

    await client.query(
      `UPDATE connector_devices
          SET lost_at = COALESCE(lost_at, NOW()),
              availability = 'offline',
              updated_at = NOW()
        WHERE id = $1`,
      [binding.device_id],
    );

    const affectedBindings = await client.query(
      `UPDATE connector_device_bindings
          SET binding_state = 'lost',
              revoked_at = COALESCE(revoked_at, NOW()),
              revoked_reason = $2,
              updated_at = NOW()
        WHERE device_id = $1 AND binding_state NOT IN ('retired')
        RETURNING connector_principal_id`,
      [binding.device_id, input.reason?.slice(0, 256) || 'device_lost'],
    );
    const affectedConnectors = Array.from(
      new Set([conn.connectorPrincipalId, ...affectedBindings.rows.map((r) => String(r.connector_principal_id))]),
    );

    const revokedCreds = await client.query(
      `UPDATE principal_credentials
          SET revoked_at = COALESCE(revoked_at, NOW())
        WHERE principal_id = ANY($1::uuid[])
          AND credential_type NOT IN ('password', 'obo_token')
          AND revoked_at IS NULL
        RETURNING id`,
      [affectedConnectors],
    );

    await auditService.record(
      {
        action: 'connector.device.lost',
        actor: input.actor,
        resourceType: 'connector_device_binding',
        resourceId: String(binding.id),
        outcome: 'success',
        metadata: {
          connectorPrincipalId: conn.connectorPrincipalId,
          deviceId: String(binding.device_id),
          revokedCredentials: revokedCreds.rows.length,
        },
      },
      client as unknown as PoolClient,
    );

    return {
      bindingId: String(binding.id),
      deviceId: String(binding.device_id),
      bindingState: 'lost',
      revokedCredentials: revokedCreds.rows.length,
    };
  }

  /**
   * Processes an authenticated connector device contact / heartbeat / telemetry
   * ping. Detects conflicting fingerprints and unconfirmed client reinstalls
   * without ever auto-confirming or guessing by label.
   */
  async recordDeviceContact(
    client: Queryable,
    input: {
      connectorPrincipalId: string;
      deviceFingerprintSha256: unknown;
      devicePublicKeySha256?: unknown;
      installEpoch?: number;
      clientVersion?: string | null;
      platform?: unknown;
      enabledCapabilities?: unknown;
      adapterQualification?: unknown;
      allowBindingMetadataUpdate?: boolean;
      availability?: DeviceAvailability;
      signalKind?: 'heartbeat' | 'telemetry_only';
    },
  ): Promise<{
    accepted: boolean;
    bindingState: BindingState;
    deviceId: string | null;
    reasonCode?: string;
  }> {
    const fp = normalizeSha256Hex(input.deviceFingerprintSha256, 'deviceFingerprintSha256', true)!;
    const pk = normalizeSha256Hex(input.devicePublicKeySha256, 'devicePublicKeySha256', false);
    const platform = normalizeOptionalPlatform(input.platform);
    const capabilities = normalizeOptionalCapabilities(input.enabledCapabilities);
    const qualification = normalizeOptionalAdapterQualification(input.adapterQualification);
    const signalKind = input.signalKind ?? 'heartbeat';
    const availability: DeviceAvailability = input.availability === 'offline' ? 'offline' : 'online';

    const res = await client.query(
      `SELECT b.*, d.device_fingerprint_sha256, d.device_public_key_sha256,
              d.install_epoch, d.lost_at, d.retired_at
         FROM connector_device_bindings b
         LEFT JOIN connector_devices d ON d.id = b.device_id
        WHERE b.connector_principal_id = $1
        ORDER BY CASE WHEN b.binding_state IN ('confirmed', 'pending_confirmation', 'stale', 'conflicting') AND b.revoked_at IS NULL THEN 0 ELSE 1 END,
                 b.updated_at DESC
        LIMIT 1`,
      [input.connectorPrincipalId],
    );
    const binding = res.rows[0];
    if (!binding) {
      // Unbound live registration: record last_seen_at ONLY, never auto-bind!
      await client.query(`UPDATE principals SET last_seen_at = NOW() WHERE id = $1`, [input.connectorPrincipalId]);
      return { accepted: true, bindingState: 'unknown', deviceId: null, reasonCode: 'UNBOUND_LIVE_REGISTRATION' };
    }

    const state = String(binding.binding_state) as BindingState;
    if (state === 'lost' || binding.lost_at) {
      throw new ConnectorDeviceBindingError(403, 'DEVICE_LOST', 'Device binding is marked lost');
    }
    if (state === 'revoked') {
      throw new ConnectorDeviceBindingError(403, 'DEVICE_REVOKED', 'Device binding has been revoked');
    }
    if (state === 'retired' || binding.retired_at) {
      throw new ConnectorDeviceBindingError(403, 'DEVICE_RETIRED', 'Device binding has been retired');
    }

    if (binding.device_fingerprint_sha256 && String(binding.device_fingerprint_sha256) !== fp) {
      await client.query(
        `UPDATE connector_device_bindings
            SET binding_state = 'conflicting',
                conflict_reason = 'multiple_device_fingerprints_detected',
                updated_at = NOW()
          WHERE id = $1`,
        [binding.id],
      );
      return {
        accepted: false,
        bindingState: 'conflicting',
        deviceId: binding.device_id ? String(binding.device_id) : null,
        reasonCode: 'DEVICE_CONFLICTING',
      };
    }

    const currentEpoch = Number(binding.install_epoch ?? 1);
    const reportedEpoch = typeof input.installEpoch === 'number' && Number.isInteger(input.installEpoch) && input.installEpoch >= 1
      ? input.installEpoch
      : currentEpoch;
    const keyMismatch = Boolean(
      pk && binding.device_public_key_sha256 && String(binding.device_public_key_sha256) !== pk,
    );

    if (reportedEpoch > currentEpoch || keyMismatch) {
      await client.query(
        `UPDATE connector_device_bindings
            SET binding_state = 'stale',
                stale_reason = $2,
                updated_at = NOW()
          WHERE id = $1`,
        [
          binding.id,
          keyMismatch ? 'device_key_mismatch_requires_repair' : 'client_reinstalled_requires_confirmation',
        ],
      );
      if (binding.device_id) {
        await client.query(
          `UPDATE connector_devices
              SET last_report_at = NOW(),
                  client_version = COALESCE($2, client_version),
                  updated_at = NOW()
            WHERE id = $1`,
          [binding.device_id, input.clientVersion ?? null],
        );
      }
      return {
        accepted: false,
        bindingState: 'stale',
        deviceId: binding.device_id ? String(binding.device_id) : null,
        reasonCode: keyMismatch ? 'DEVICE_KEY_MISMATCH' : 'REINSTALL_STALE',
      };
    }

    const canUpdateConfirmedMetadata = Boolean(input.allowBindingMetadataUpdate && state === 'confirmed');
    if (binding.device_id) {
      await client.query(
        `UPDATE connector_devices
            SET availability = CASE WHEN $2 = 'telemetry_only' THEN availability ELSE $3 END,
                last_report_at = NOW(),
                last_contact_at = CASE WHEN $2 = 'telemetry_only' THEN last_contact_at ELSE NOW() END,
                client_version = COALESCE($4, client_version),
                platform = COALESCE($5, platform),
                updated_at = NOW()
          WHERE id = $1`,
        [
          binding.device_id,
          signalKind,
          availability,
          input.clientVersion ?? null,
          canUpdateConfirmedMetadata ? platform : null,
        ],
      );
    }
    if (canUpdateConfirmedMetadata && (capabilities !== null || qualification !== null)) {
      await client.query(
        `UPDATE connector_device_bindings
            SET enabled_capabilities = COALESCE($2::jsonb, enabled_capabilities),
                adapter_qualification = COALESCE($3, adapter_qualification),
                updated_at = NOW()
          WHERE id = $1 AND binding_state = 'confirmed'`,
        [
          binding.id,
          capabilities !== null ? JSON.stringify(capabilities) : null,
          qualification,
        ],
      );
    }
    await client.query(`UPDATE principals SET last_seen_at = NOW() WHERE id = $1`, [input.connectorPrincipalId]);

    return {
      accepted: true,
      bindingState: state,
      deviceId: binding.device_id ? String(binding.device_id) : null,
    };
  }

  /**
   * Routes a test event or task delivery ONLY to the exact confirmed online
   * bound device. Never infers by label and never fails over to another
   * device or connector with the same provider name.
   */
  async routeAndDeliverToConfirmedDevice(
    client: Queryable,
    input: {
      targetConnectorId: string;
      expectedDeviceId?: string | null;
      deliveryKind: 'test_event' | 'task_wake' | 'task_webhook';
      taskId?: string | null;
      channel?: DeliveryChannel;
      initiatedByPrincipalId?: string | null;
      actor?: AuditActor;
      deliverFn?: (target: {
        serviceId: string | null;
        connectorPrincipalId: string;
        deviceId: string;
        bindingId: string;
        organizationKey: string;
        providerName: string;
      }) => Promise<boolean>;
    },
  ): Promise<{ delivered: boolean; status: number; receipt: DeliveryReceiptRecord }> {
    if (!UUID_RE.test(input.targetConnectorId)) {
      throw new ConnectorDeviceBindingError(400, 'INVALID_CONNECTOR_ID', 'targetConnectorId must be a UUID');
    }
    const res = await client.query(
      `SELECT p.id AS connector_principal_id,
              p.handle AS principal_handle,
              p.display_name AS principal_display_name,
              p.status AS principal_status,
              s.id AS service_id,
              s.name AS service_name,
              s.status AS service_status,
              s.delivery_mode,
              s.organization_key AS service_org_key,
              EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = p.id) AS is_held,
              cdb.id AS binding_id,
              cdb.device_id,
              cdb.organization_key AS binding_org_key,
              cdb.binding_state,
              cdb.adapter_qualification,
              cd.availability,
              cd.lost_at,
              cd.retired_at
         FROM principals p
         LEFT JOIN services s ON s.principal_id = p.id
         LEFT JOIN LATERAL (
           SELECT *
             FROM connector_device_bindings b
            WHERE b.connector_principal_id = p.id
            ORDER BY CASE WHEN b.binding_state IN ('confirmed', 'pending_confirmation', 'stale', 'conflicting') AND b.revoked_at IS NULL THEN 0 ELSE 1 END,
                     b.updated_at DESC
            LIMIT 1
         ) cdb ON TRUE
         LEFT JOIN connector_devices cd ON cd.id = cdb.device_id
        WHERE (p.id = $1 OR s.id = $1) AND p.kind = 'service'
        LIMIT 1`,
      [input.targetConnectorId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new ConnectorDeviceBindingError(404, 'CONNECTOR_NOT_FOUND', 'Target connector not found');
    }

    const connectorPrincipalId = String(row.connector_principal_id);
    const serviceId = row.service_id ? String(row.service_id) : null;
    const providerName = String(row.service_name ?? row.principal_display_name ?? row.principal_handle);
    const orgKey = String(row.binding_org_key ?? row.service_org_key ?? 'default');
    const bindingId = row.binding_id ? String(row.binding_id) : null;
    const deviceId = row.device_id ? String(row.device_id) : null;
    const bindingState: BindingState = row.binding_state ? (String(row.binding_state) as BindingState) : 'unknown';
    const availability: DeviceAvailability = row.availability ? (String(row.availability) as DeviceAvailability) : 'unknown';
    const serviceStatus = row.service_status ? String(row.service_status) : 'draft';
    const channel: DeliveryChannel = input.channel
      ?? (row.delivery_mode === 'webhook' ? 'webhook' : row.delivery_mode === 'poll' ? 'poll' : input.deliveryKind === 'test_event' ? 'test_channel' : 'wake_ws');

    let outcome: DeliveryOutcome | null = null;
    let reasonCode: string | null = null;

    if (Boolean(row.is_held) || String(row.principal_status) !== 'active') {
      outcome = 'refused';
      reasonCode = Boolean(row.is_held) ? 'CONNECTOR_HELD' : 'PRINCIPAL_INACTIVE';
    } else if (serviceStatus === 'draft') {
      outcome = 'draft_connector';
      reasonCode = 'CONNECTOR_DRAFT_NOT_EXECUTABLE';
    } else if (serviceStatus === 'retired') {
      outcome = 'retired';
      reasonCode = 'CONNECTOR_RETIRED';
    } else if (!bindingId || !deviceId || bindingState === 'unknown') {
      outcome = 'unknown';
      reasonCode = 'DEVICE_UNBOUND';
    } else if (bindingState === 'pending_confirmation') {
      outcome = 'unconfirmed';
      reasonCode = 'DEVICE_UNCONFIRMED';
    } else if (bindingState === 'lost' || row.lost_at) {
      outcome = 'lost';
      reasonCode = 'DEVICE_LOST';
    } else if (bindingState === 'retired' || row.retired_at) {
      outcome = 'retired';
      reasonCode = 'DEVICE_RETIRED';
    } else if (bindingState === 'revoked') {
      outcome = 'revoked';
      reasonCode = 'DEVICE_REVOKED';
    } else if (bindingState === 'conflicting') {
      outcome = 'conflicting';
      reasonCode = 'DEVICE_CONFLICTING';
    } else if (bindingState === 'stale') {
      outcome = 'stale';
      reasonCode = 'DEVICE_STALE';
    } else if (input.expectedDeviceId && input.expectedDeviceId.toLowerCase() !== deviceId.toLowerCase()) {
      outcome = 'refused';
      reasonCode = 'DEVICE_MISMATCH';
    } else if (availability !== 'online') {
      outcome = 'offline';
      reasonCode = 'DEVICE_OFFLINE_NO_FAILOVER';
    }

    if (outcome === null) {
      const ok = input.deliverFn
        ? await input.deliverFn({
            serviceId,
            connectorPrincipalId,
            deviceId: deviceId!,
            bindingId: bindingId!,
            organizationKey: orgKey,
            providerName,
          })
        : true;
      outcome = ok ? 'delivered' : 'offline';
      reasonCode = ok ? 'DELIVERED_TO_CONFIRMED_DEVICE' : 'DELIVERY_TRANSPORT_FAILED';
    }

    const inserted = await client.query(
      `INSERT INTO connector_device_delivery_receipts (
         delivery_kind, task_id, service_id, connector_principal_id, target_device_id, binding_id,
         organization_key, provider_name, channel, outcome, reason_code, failover_attempted,
         initiated_by_principal_id, acknowledged_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, FALSE, $12, $13)
       RETURNING *`,
      [
        input.deliveryKind,
        input.taskId ?? null,
        serviceId,
        connectorPrincipalId,
        deviceId,
        bindingId,
        orgKey,
        providerName,
        channel,
        outcome,
        reasonCode,
        input.initiatedByPrincipalId ?? null,
        outcome === 'delivered' ? new Date().toISOString() : null,
      ],
    );
    const recRow = inserted.rows[0];
    const receipt: DeliveryReceiptRecord = {
      id: String(recRow.id),
      deliveryKind: recRow.delivery_kind,
      taskId: recRow.task_id ? String(recRow.task_id) : null,
      serviceId: recRow.service_id ? String(recRow.service_id) : null,
      connectorPrincipalId: String(recRow.connector_principal_id),
      targetDeviceId: recRow.target_device_id ? String(recRow.target_device_id) : null,
      bindingId: recRow.binding_id ? String(recRow.binding_id) : null,
      organizationKey: String(recRow.organization_key),
      providerName: String(recRow.provider_name),
      channel: recRow.channel,
      outcome: recRow.outcome,
      reasonCode: recRow.reason_code ? String(recRow.reason_code) : null,
      failoverAttempted: false,
      initiatedByPrincipalId: recRow.initiated_by_principal_id ? String(recRow.initiated_by_principal_id) : null,
      acknowledgedAt: isoOrNull(recRow.acknowledged_at),
      createdAt: isoOrNull(recRow.created_at) ?? new Date().toISOString(),
    };

    if (input.actor) {
      await auditService.record(
        {
          action: 'connector.device.delivery_receipt',
          actor: input.actor,
          resourceType: 'connector_device_delivery_receipt',
          resourceId: receipt.id,
          outcome: outcome === 'delivered' ? 'success' : 'denied',
          metadata: {
            deliveryKind: input.deliveryKind,
            connectorPrincipalId,
            targetDeviceId: deviceId,
            bindingId,
            channel,
            deliveryOutcome: outcome,
            reasonCode,
            failoverAttempted: false,
          },
        },
        client as unknown as PoolClient,
      );
    }

    return {
      delivered: outcome === 'delivered',
      status: outcome === 'delivered' ? 200 : 409,
      receipt,
    };
  }

  async listReceipts(
    connectorId: string,
    viewerAccountId: string | null,
    limit = 20,
  ): Promise<DeliveryReceiptRecord[]> {
    if (!UUID_RE.test(connectorId)) return [];
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 100));
    const res = await this.db.query(
      `SELECT r.*, p.parent_principal_id AS owner_account_id
         FROM connector_device_delivery_receipts r
         JOIN principals p ON p.id = r.connector_principal_id
        WHERE r.connector_principal_id = $1 OR r.service_id = $1
        ORDER BY r.created_at DESC
        LIMIT $2`,
      [connectorId, safeLimit],
    );
    return res.rows.map((row) => {
      const isOwner = Boolean(viewerAccountId && String(row.owner_account_id ?? '').toLowerCase() === viewerAccountId.toLowerCase());
      return {
        id: String(row.id),
        deliveryKind: row.delivery_kind,
        taskId: row.task_id ? String(row.task_id) : null,
        serviceId: row.service_id ? String(row.service_id) : null,
        connectorPrincipalId: String(row.connector_principal_id),
        targetDeviceId: row.target_device_id ? String(row.target_device_id) : null,
        bindingId: row.binding_id ? String(row.binding_id) : null,
        organizationKey: String(row.organization_key),
        providerName: String(row.provider_name),
        channel: row.channel,
        outcome: row.outcome,
        reasonCode: row.reason_code ? String(row.reason_code) : null,
        failoverAttempted: false,
        initiatedByPrincipalId: isOwner && row.initiated_by_principal_id ? String(row.initiated_by_principal_id) : null,
        acknowledgedAt: isoOrNull(row.acknowledged_at),
        createdAt: isoOrNull(row.created_at) ?? new Date().toISOString(),
      };
    });
  }
}

export const connectorDeviceBindingService = new ConnectorDeviceBindingService();
