import { authenticatedFetch } from '../utils/auth';
import {
  TOOL_AREA_INFO,
  type AreaAudienceEntry,
  type BuiltinToolEntry,
  type ConnectorToolEntry,
  type ConnectorToolSettingsRecord,
  type ConnectorToolShareSummary,
  type ShareableTargetOption,
  type SkillLinkTarget,
  type SkillToolLinkRecord,
  type ToolArea,
  type ToolDetailAnswer,
  type ToolEffect,
  type ToolRegistrySettingsRecord,
} from '../types/tool';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export class ToolsRequestError extends Error {
  status: number;
  code: string;
  challenge?: Record<string, unknown>;
  field?: string;

  constructor(
    message: string,
    status: number,
    code = 'TOOLS_REQUEST_ERROR',
    challenge?: Record<string, unknown>,
    field?: string,
  ) {
    super(message);
    this.name = 'ToolsRequestError';
    this.status = status;
    this.code = code;
    this.challenge = challenge;
    this.field = field;
  }
}

export function isBuiltinToolEntry(value: unknown): value is BuiltinToolEntry {
  return Boolean(
    value
    && typeof value === 'object'
    && (value as BuiltinToolEntry).origin === 'builtin_operation'
    && typeof (value as BuiltinToolEntry).name === 'string',
  );
}

export function isConnectorToolEntry(value: unknown): value is ConnectorToolEntry {
  return Boolean(
    value
    && typeof value === 'object'
    && (value as ConnectorToolEntry).origin === 'connector_unit'
    && typeof (value as ConnectorToolEntry).serviceId === 'string',
  );
}

async function parseJsonOrThrow<T>(response: Response, fallbackMessage: string): Promise<T> {
  const data = await response.json().catch(() => ({} as Record<string, unknown>));
  if (!response.ok) {
    const code = typeof data.code === 'string' ? data.code : 'TOOLS_REQUEST_ERROR';
    const message = typeof data.error === 'string'
      ? data.error
      : typeof data.message === 'string'
        ? data.message
        : fallbackMessage;
    const field = typeof data.field === 'string' ? data.field : undefined;
    throw new ToolsRequestError(message, response.status, code, data, field);
  }
  return data as T;
}

export interface ToolListFilters {
  origin?: 'all' | 'builtin' | 'connector' | 'builtin_operation' | 'connector_unit';
  area?: ToolArea | '';
  effect?: ToolEffect | '';
  service?: string;
  skill?: string;
  enabled?: 'all' | 'true' | 'false';
  q?: string;
}

function defaultAreasFromItems(builtins: BuiltinToolEntry[]): AreaAudienceEntry[] {
  return TOOL_AREA_INFO.map((info) => {
    const first = builtins.find((b) => (b.area ?? 'rest') === info.area);
    return {
      area: info.area,
      title: info.title,
      explanation: info.explanation,
      audienceMode: first?.audienceMode ?? 'everyone',
      allowedForMe: first?.audienceAllowed ?? true,
      revision: '00000000-0000-0000-0000-000000000000',
      updatedByPrincipalId: null,
      updatedAt: new Date(0).toISOString(),
      members: [],
    };
  });
}

export async function fetchTools(
  filters: ToolListFilters = {},
  signal?: AbortSignal,
): Promise<{
  builtins: BuiltinToolEntry[];
  connectors: ConnectorToolEntry[];
  areas: AreaAudienceEntry[];
  viewerCanAddTools?: boolean;
}> {
  const params = new URLSearchParams();
  if (filters.origin && filters.origin !== 'all') {
    params.set('origin', filters.origin);
  }
  if (filters.area) params.set('area', filters.area);
  if (filters.effect) params.set('effect', filters.effect);
  if (filters.service) params.set('service', filters.service);
  if (filters.skill) params.set('skill', filters.skill);
  if (filters.enabled && filters.enabled !== 'all') params.set('enabled', filters.enabled);
  if (filters.q && filters.q.trim()) params.set('q', filters.q.trim());

  const qs = params.toString();
  const url = qs ? `${API_BASE_URL}/tools?${qs}` : `${API_BASE_URL}/tools`;
  const response = await authenticatedFetch(url, { signal });
  const data = await parseJsonOrThrow<{
    builtins?: BuiltinToolEntry[];
    connectors?: ConnectorToolEntry[];
    areas?: AreaAudienceEntry[];
    viewerCanAddTools?: boolean;
  }>(response, 'Could not load tools.');

  const builtins = Array.isArray(data.builtins) ? data.builtins : [];
  const connectors = Array.isArray(data.connectors) ? data.connectors : [];
  const areas = Array.isArray(data.areas) && data.areas.length > 0
    ? data.areas
    : defaultAreasFromItems(builtins);
  return {
    builtins,
    connectors,
    areas,
    viewerCanAddTools: typeof data.viewerCanAddTools === 'boolean' ? data.viewerCanAddTools : undefined,
  };
}

export async function fetchToolDetail(idOrSlug: string, signal?: AbortSignal): Promise<ToolDetailAnswer> {
  const response = await authenticatedFetch(`${API_BASE_URL}/tools/${encodeURIComponent(idOrSlug)}`, { signal });
  return parseJsonOrThrow<ToolDetailAnswer>(response, 'Could not load tool details.');
}

export async function fetchToolAreas(signal?: AbortSignal): Promise<AreaAudienceEntry[]> {
  const response = await authenticatedFetch(`${API_BASE_URL}/tools/areas`, { signal });
  const data = await parseJsonOrThrow<{ areas?: AreaAudienceEntry[] }>(response, 'Could not load tool areas.');
  return Array.isArray(data.areas) ? data.areas : [];
}

export async function updateToolAreaAudience(
  area: ToolArea,
  input: {
    audienceMode: 'everyone' | 'restricted';
    members: Array<{ subjectType: 'account' | 'group'; subjectId: string }>;
    stepUpToken?: string;
  },
): Promise<AreaAudienceEntry> {
  const body: Record<string, unknown> = {
    audienceMode: input.audienceMode,
    members: input.members,
  };
  if (input.stepUpToken) body.stepUpToken = input.stepUpToken;
  const response = await authenticatedFetch(`${API_BASE_URL}/tools/areas/${encodeURIComponent(area)}/audience`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await parseJsonOrThrow<{ area: AreaAudienceEntry }>(response, 'Could not update area audience.');
  return data.area;
}

export async function fetchConnectorShares(
  serviceId: string,
  signal?: AbortSignal,
): Promise<ConnectorToolShareSummary & { serviceId: string; slug: string; name: string }> {
  const response = await authenticatedFetch(`${API_BASE_URL}/tools/connectors/${encodeURIComponent(serviceId)}/shares`, { signal });
  return parseJsonOrThrow(response, 'Could not load installed tool shares.');
}

export async function updateConnectorShares(
  serviceId: string,
  input: {
    audienceMode: 'restricted' | 'everyone';
    shares: Array<{ subjectType: 'account' | 'group'; subjectId: string }>;
    stepUpToken?: string;
  },
): Promise<ConnectorToolShareSummary & { serviceId: string; slug: string; name: string }> {
  const body: Record<string, unknown> = {
    audienceMode: input.audienceMode,
    shares: input.shares,
  };
  if (input.stepUpToken) body.stepUpToken = input.stepUpToken;
  const response = await authenticatedFetch(`${API_BASE_URL}/tools/connectors/${encodeURIComponent(serviceId)}/shares`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return parseJsonOrThrow(response, 'Could not update installed tool shares.');
}

export interface GuidedConnectorCreateInput {
  slug: string;
  name: string;
  description: string;
  kind?: 'connector';
  area?: ToolArea;
  deliveryMode: 'poll' | 'webhook';
  endpointUrl?: string;
  ownerPrincipalId?: string | null;
  visibilityTier?: 'unrestricted' | 'assigned-only';
  units?: Array<{
    unitRef: string;
    kind: 'template' | 'workflow' | 'flow' | 'graph' | 'agent';
    title: string;
    summary?: string;
    description?: string;
    area?: ToolArea;
    roles?: Array<'implementer' | 'shepherd' | 'verifier'>;
  }>;
  stepUpToken?: string;
}

export async function createGuidedConnectorTool(input: GuidedConnectorCreateInput): Promise<{
  connector: ConnectorToolEntry;
  service: unknown;
}> {
  const response = await authenticatedFetch(`${API_BASE_URL}/tools/connectors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...input,
      kind: input.kind ?? 'connector',
    }),
  });
  return parseJsonOrThrow(response, 'Could not register Connector tool.');
}

export async function refreshConnectorUnits(serviceId: string): Promise<Record<string, unknown>> {
  const response = await authenticatedFetch(`${API_BASE_URL}/tools/connectors/${encodeURIComponent(serviceId)}/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  return parseJsonOrThrow(response, 'Could not refresh Connector units.');
}

export async function fetchManagerGroupSettings(signal?: AbortSignal): Promise<ToolRegistrySettingsRecord> {
  const response = await authenticatedFetch(`${API_BASE_URL}/tools/settings/manager-group`, { signal });
  const data = await parseJsonOrThrow<{ settings: ToolRegistrySettingsRecord }>(
    response,
    'Could not load Tool Managers Group settings.',
  );
  return data.settings;
}

export async function updateManagerGroup(
  managerGroupPrincipalId: string | null,
  stepUpToken?: string,
): Promise<ToolRegistrySettingsRecord> {
  const body: Record<string, unknown> = { managerGroupPrincipalId };
  if (stepUpToken) body.stepUpToken = stepUpToken;
  const response = await authenticatedFetch(`${API_BASE_URL}/tools/settings/manager-group`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await parseJsonOrThrow<{ settings: ToolRegistrySettingsRecord }>(
    response,
    'Could not update Tool Managers Group.',
  );
  return data.settings;
}

export async function toggleConnectorTools(
  serviceId: string,
  enabled: boolean,
  stepUpToken?: string,
): Promise<{
  seam: 'direct' | 'change-request';
  settings?: ConnectorToolSettingsRecord;
  approval?: { id: string; status: string };
}> {
  const action = enabled ? 'enable' : 'disable';
  const body: Record<string, unknown> = {};
  if (stepUpToken) body.stepUpToken = stepUpToken;
  const response = await authenticatedFetch(
    `${API_BASE_URL}/tools/connectors/${encodeURIComponent(serviceId)}/${action}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  return parseJsonOrThrow(response, `Could not ${action} Connector tool dispatch.`);
}

export async function updateConnectorToolOwner(
  serviceId: string,
  ownerPrincipalId: string | null,
  stepUpToken?: string,
): Promise<{
  seam: 'direct' | 'change-request';
  settings?: ConnectorToolSettingsRecord;
  approval?: { id: string; status: string };
}> {
  const body: Record<string, unknown> = { ownerPrincipalId, stepUpToken };
  const response = await authenticatedFetch(
    `${API_BASE_URL}/tools/connectors/${encodeURIComponent(serviceId)}/owner`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  return parseJsonOrThrow(response, 'Could not update Connector tool owner.');
}

function linkEndpoint(target: SkillLinkTarget, skillId: string): string {
  if (target.origin === 'builtin_operation') {
    return `${API_BASE_URL}/tools/builtins/${encodeURIComponent(target.builtinName)}/skills/${encodeURIComponent(skillId)}`;
  }
  return `${API_BASE_URL}/tools/connectors/${encodeURIComponent(target.serviceId)}/units/${encodeURIComponent(target.unitRef)}/skills/${encodeURIComponent(skillId)}`;
}

export async function linkSkillToTool(
  target: SkillLinkTarget,
  skillId: string,
  relationNote?: string,
): Promise<SkillToolLinkRecord> {
  const body: Record<string, unknown> = {};
  if (relationNote && relationNote.trim()) body.relationNote = relationNote.trim();
  const response = await authenticatedFetch(linkEndpoint(target, skillId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await parseJsonOrThrow<{ link: SkillToolLinkRecord }>(response, 'Could not link skill to tool.');
  return data.link;
}

export async function unlinkSkillFromTool(target: SkillLinkTarget, skillId: string): Promise<void> {
  const response = await authenticatedFetch(linkEndpoint(target, skillId), { method: 'DELETE' });
  await parseJsonOrThrow(response, 'Could not unlink skill from tool.');
}

export interface ReadableSkillOption {
  id: string;
  name: string;
}

export async function fetchReadableSkills(signal?: AbortSignal): Promise<ReadableSkillOption[]> {
  const response = await authenticatedFetch(`${API_BASE_URL}/skills?limit=200`, { signal });
  const data = await parseJsonOrThrow<{ skills?: Array<{ id: string; name: string }> }>(
    response,
    'Could not load skills.',
  );
  return Array.isArray(data.skills)
    ? data.skills.map((s) => ({ id: s.id, name: s.name }))
    : [];
}

export async function fetchShareableTargets(
  query = '',
  limit = 100,
  signal?: AbortSignal,
): Promise<ShareableTargetOption[]> {
  const params = new URLSearchParams();
  if (query.trim()) params.set('q', query.trim());
  params.set('limit', String(limit));
  const response = await authenticatedFetch(`${API_BASE_URL}/object-access/shareable-targets?${params.toString()}`, {
    signal,
  });
  const data = await parseJsonOrThrow<{
    groups?: Array<{ id: string; name: string; activeMemberCount?: number }>;
    people?: Array<{ id: string; handle: string; displayName?: string | null; accountRoleCeiling?: string }>;
  }>(response, 'Could not load shareable people and groups.');
  const groups: ShareableTargetOption[] = (data.groups ?? []).map((g) => ({
    subjectType: 'group',
    subjectId: g.id,
    label: g.name,
    handle: null,
    subtitle: typeof g.activeMemberCount === 'number' ? `Group · ${g.activeMemberCount} members` : 'Group',
  }));
  const people: ShareableTargetOption[] = (data.people ?? []).map((p) => ({
    subjectType: 'account',
    subjectId: p.id,
    label: p.displayName ? `${p.displayName} (${p.handle})` : p.handle,
    handle: p.handle,
    subtitle: p.accountRoleCeiling ? `Person · ${p.accountRoleCeiling}` : 'Person',
  }));
  return [...groups, ...people];
}
