/**
 * Registry-backed data for the connector-first execution profile form
 * (RH-P2.2): the published Connector list and per-service capability
 * descriptors. A small module-level cache keeps the three task modals from
 * refetching the same registry on every mount (the scout flagged the
 * per-mount fetch pattern of useTaskModelOptions as a hazard to avoid).
 */
import { useEffect, useState } from 'react';
import { authenticatedFetch } from '../utils/auth';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';
const CACHE_TTL_MS = 60_000;

export type ConnectorSelectability = 'personal' | 'on_approval' | 'shared';

export interface ConnectorDeviceSummary {
  bindingId?: string | null;
  deviceId?: string | null;
  bindingState: 'confirmed' | 'pending_confirmation' | 'unknown' | 'stale' | 'conflicting' | 'revoked' | 'lost' | 'retired';
  visibleDeviceLabel?: string | null;
  displayAlias?: string | null;
  availability: 'online' | 'offline' | 'unknown';
  reportingFreshness: 'fresh' | 'stale' | 'never_contacted';
  launchReadiness: 'ready' | 'not_ready' | 'manual_only' | 'disabled';
  launchBlockers?: string[];
  clientVersion?: string | null;
  enabledCapabilities?: string[];
  lastContactAt?: string | null;
  lastReportAt?: string | null;
  isUnboundLiveRegistration?: boolean;
  isViewerOwner?: boolean;
}

export interface ConnectorSummary {
  id: string;
  slug: string;
  name: string;
  principalId?: string | null;
  ownerPrincipalId?: string | null;
  ownerHandle?: string | null;
  ownerDisplayName?: string | null;
  selectability?: ConnectorSelectability;
  automationMarked?: boolean;
  organizationKey?: string;
  deviceBinding?: ConnectorDeviceSummary;
  currentDescriptorVersion: number | null;
}

export interface DescriptorAvailabilityCondition {
  setting: string;
  in: Array<string | boolean>;
}

export interface DescriptorEnumValue {
  value: string;
  label?: string;
  availableWhen?: DescriptorAvailabilityCondition[];
}

export interface DescriptorField {
  key: string;
  type: 'enum' | 'boolean' | 'number' | 'string' | 'secretReference' | 'resourceSelector';
  label?: string;
  help?: string;
  required?: boolean;
  default?: string | number | boolean;
  values?: DescriptorEnumValue[];
  allowedReferences?: string[];
  parameters?: DescriptorField[];
  availableWhen?: DescriptorAvailabilityCondition[];
}

export type DescriptorUnitRole = 'implementer' | 'shepherd' | 'verifier';

export interface DescriptorUnit {
  unitRef: string;
  title?: string;
  label?: string;
  kind?: string;
  summary?: string;
  description?: string;
  version?: string;
  tags?: string[];
  roles?: readonly (DescriptorUnitRole | string)[];
  inputs?: DescriptorField[];
  schemaOrigin?: string;
}

export interface ConnectorDescriptor {
  version: number;
  contentHash?: string;
  retired: boolean;
  personality?: 'ignored';
  options: DescriptorField[];
  units?: DescriptorUnit[];
}

let connectorCache: { at: number; list: ConnectorSummary[] } | null = null;
const descriptorCache = new Map<string, { at: number; descriptor: ConnectorDescriptor }>();

/** Test seam: clears the module caches between vitest cases. */
export function clearConnectorOptionCaches(): void {
  connectorCache = null;
  descriptorCache.clear();
}

async function fetchConnectors(): Promise<ConnectorSummary[]> {
  if (connectorCache && Date.now() - connectorCache.at < CACHE_TTL_MS) return connectorCache.list;
  const response = await authenticatedFetch(`${API_BASE}/services?kind=connector&status=published`);
  if (!response.ok) throw new Error(`services list failed (${response.status})`);
  const data = await response.json();
  const list: ConnectorSummary[] = (data?.services || []).map((service: any) => ({
    id: service.id,
    slug: service.slug,
    name: service.name,
    principalId: service.principalId ?? null,
    ...(service.ownerPrincipalId !== undefined ? { ownerPrincipalId: service.ownerPrincipalId ?? null } : {}),
    ...(service.ownerHandle !== undefined ? { ownerHandle: service.ownerHandle ?? null } : {}),
    ...(service.ownerDisplayName !== undefined ? { ownerDisplayName: service.ownerDisplayName ?? null } : {}),
    ...(service.selectability === 'personal' || service.selectability === 'on_approval' || service.selectability === 'shared'
      ? { selectability: service.selectability }
      : {}),
    ...(typeof service.organizationKey === 'string' ? { organizationKey: service.organizationKey } : {}),
    ...(service.deviceBinding && typeof service.deviceBinding === 'object' ? { deviceBinding: service.deviceBinding } : {}),
    automationMarked: Boolean(service.automationMarked),
    currentDescriptorVersion: service.currentDescriptorVersion ?? null,
    selectability: service.selectability,
  }));
  connectorCache = { at: Date.now(), list };
  return list;
}

async function fetchDescriptor(serviceId: string): Promise<ConnectorDescriptor> {
  const cached = descriptorCache.get(serviceId);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.descriptor;
  const response = await authenticatedFetch(`${API_BASE}/services/${encodeURIComponent(serviceId)}/descriptor`);
  if (!response.ok) throw new Error(`descriptor read failed (${response.status})`);
  const data = await response.json();
  const versionRecord = data?.descriptorVersion || {};
  const units = Array.isArray(versionRecord.descriptor?.units)
    ? (versionRecord.descriptor.units as DescriptorUnit[])
    : undefined;
  const descriptor: ConnectorDescriptor = {
    version: versionRecord.version ?? 0,
    ...(typeof versionRecord.contentHash === 'string' ? { contentHash: versionRecord.contentHash } : {}),
    retired: Boolean(versionRecord.retiredAt),
    ...(versionRecord.descriptor?.personality === 'ignored' ? { personality: 'ignored' as const } : {}),
    options: versionRecord.descriptor?.options || [],
    ...(units ? { units } : {}),
  };
  descriptorCache.set(serviceId, { at: Date.now(), descriptor });
  return descriptor;
}

export function useConnectors(): { connectors: ConnectorSummary[]; loading: boolean; error: string | null } {
  const [connectors, setConnectors] = useState<ConnectorSummary[]>(connectorCache?.list ?? []);
  const [loading, setLoading] = useState(!connectorCache);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchConnectors()
      .then((list) => { if (!cancelled) { setConnectors(list); setError(null); } })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : 'registry unavailable'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  return { connectors, loading, error };
}

export function useConnectorDescriptor(serviceId: string | null): {
  descriptor: ConnectorDescriptor | null;
  loading: boolean;
  error: string | null;
} {
  const [descriptor, setDescriptor] = useState<ConnectorDescriptor | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!serviceId) {
      setDescriptor(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    fetchDescriptor(serviceId)
      .then((d) => { if (!cancelled) { setDescriptor(d); setError(null); } })
      .catch((e) => { if (!cancelled) { setDescriptor(null); setError(e instanceof Error ? e.message : 'descriptor unavailable'); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [serviceId]);

  return { descriptor, loading, error };
}
