export type ToolEffect = 'session' | 'read' | 'change';
export type UnitKind = 'template' | 'workflow' | 'flow' | 'graph' | 'agent';
export type UnitRole = 'implementer' | 'shepherd' | 'verifier';
export type UnitSchemaOrigin = 'declared' | 'discovered';

export const TOOL_AREAS = [
  'tasks',
  'knowledge',
  'blueprints',
  'projects',
  'phases',
  'access',
  'telemetry',
  'rest',
] as const;

export type ToolArea = (typeof TOOL_AREAS)[number];

export interface ToolAreaInfo {
  area: ToolArea;
  title: string;
  explanation: string;
}

export const TOOL_AREA_INFO: readonly ToolAreaInfo[] = [
  {
    area: 'tasks',
    title: 'Tasks',
    explanation: 'Create, read, update, claim, review, and finish Tasks, subtasks, links, and task leases.',
  },
  {
    area: 'knowledge',
    title: 'Knowledge',
    explanation: 'Search Knowledge Sources, read and propose notes, check documents, and view knowledge statistics.',
  },
  {
    area: 'blueprints',
    title: 'Blueprints',
    explanation: 'Browse, validate, author, version, and instantiate reusable Task Blueprints.',
  },
  {
    area: 'projects',
    title: 'Projects',
    explanation: 'List, create, update, archive, and manage Projects, resources, context, and charters.',
  },
  {
    area: 'phases',
    title: 'Phases',
    explanation: 'List, create, update, archive, restore, and reorder Phases within Projects.',
  },
  {
    area: 'access',
    title: 'Access',
    explanation: 'Inspect principals, permissions, access requests, warrants, Permission Map paths, and agent mint/reveal/revoke acts.',
  },
  {
    area: 'telemetry',
    title: 'Telemetry',
    explanation: 'View agent presence, session activity, usage holds, and telemetry statistics.',
  },
  {
    area: 'rest',
    title: 'Rest',
    explanation: 'Reports, Skills, Personalities, Services, Messaging Gateway, action items, Tools registry reads, and installed Connector units.',
  },
] as const;

export function isToolArea(value: unknown): value is ToolArea {
  return typeof value === 'string' && (TOOL_AREAS as readonly string[]).includes(value);
}

export function toolAreaInfoOf(area: ToolArea | undefined | null): ToolAreaInfo {
  if (area && isToolArea(area)) {
    return TOOL_AREA_INFO.find((entry) => entry.area === area) ?? TOOL_AREA_INFO[TOOL_AREA_INFO.length - 1];
  }
  return TOOL_AREA_INFO[TOOL_AREA_INFO.length - 1];
}

export interface LinkedSkillSummary {
  linkId: string;
  skillId: string;
  skillName: string;
  relationNote: string | null;
  createdAt: string;
}

export interface DescriptorParameterOption {
  label: string;
  value: string;
}

export interface DescriptorParameter {
  name: string;
  label?: string;
  type: string;
  required?: boolean;
  description?: string;
  defaultValue?: unknown;
  options?: Array<string | DescriptorParameterOption>;
  secretRef?: string;
  resourceType?: string;
}

export interface ToolAudienceSubjectEntry {
  subjectType: 'account' | 'group';
  subjectId: string;
  label: string;
  handle: string | null;
  createdAt: string;
}

export interface AreaAudienceEntry {
  area: ToolArea;
  title: string;
  explanation: string;
  audienceMode: 'everyone' | 'restricted';
  allowedForMe: boolean;
  revision: string;
  updatedByPrincipalId: string | null;
  updatedAt: string;
  members: ToolAudienceSubjectEntry[];
}

export interface ConnectorToolShareSummary {
  audienceMode: 'restricted' | 'everyone';
  sharedWithMe: boolean;
  shareCount: number;
  shares?: ToolAudienceSubjectEntry[];
}

export interface BuiltinToolEntry {
  origin: 'builtin_operation';
  id: string;
  name: string;
  description: string;
  area?: ToolArea;
  humanTitle?: string;
  humanSummary?: string;
  humanLongDescription?: string;
  permissionLabel?: string;
  cliExample?: string;
  mcpExample?: string;
  audienceMode?: 'everyone' | 'restricted';
  audienceAllowed?: boolean;
  plane: string;
  effect: ToolEffect;
  requiredScope: string | null;
  inputSchema: Record<string, unknown>;
  isEnabled: true;
  linkedSkills: LinkedSkillSummary[];
}

export interface ConnectorUnitView {
  unitRef: string;
  kind: UnitKind;
  title: string;
  summary?: string | null;
  area?: ToolArea;
  description: string | null;
  version: string | null;
  tags: string[];
  roles: UnitRole[];
  inputs: DescriptorParameter[];
  schemaOrigin: UnitSchemaOrigin;
  cliExample?: string;
  mcpExample?: string;
  linkedSkills: LinkedSkillSummary[];
}

export interface LegacyListedToolView {
  name: string;
  description: string | null;
  status: 'listed_not_runnable';
}

export interface ConnectorToolEntry {
  origin: 'connector_unit';
  serviceId: string;
  slug: string;
  name: string;
  description: string;
  status: string;
  visibilityTier: string;
  currentDescriptorVersion: number | null;
  isEnabled: boolean;
  hasSettingsRow: boolean;
  ownerPrincipalId: string | null;
  revision: string | null;
  audienceMode?: 'restricted' | 'everyone';
  sharedWithMe?: boolean;
  shareCount?: number;
  canManageShares?: boolean;
  shares?: ToolAudienceSubjectEntry[];
  units: ConnectorUnitView[];
  legacyListedTools: LegacyListedToolView[];
}

export interface ConnectorToolSettingsRecord {
  serviceId: string;
  slug: string;
  name: string;
  isEnabled: boolean;
  audienceMode?: 'restricted' | 'everyone';
  hasSettingsRow: boolean;
  ownerPrincipalId: string | null;
  revision: string | null;
  updatedByPrincipalId: string | null;
  updatedAt: string | null;
}

export interface ToolRegistrySettingsRecord {
  managerGroupPrincipalId: string | null;
  managerGroupName: string | null;
  revision: string;
  updatedByPrincipalId: string | null;
  updatedAt: string;
}

export interface SkillToolLinkRecord {
  id: string;
  skillId: string;
  serviceId: string | null;
  unitRef: string | null;
  builtinName: string | null;
  relationNote: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
}

export interface ShareableTargetOption {
  subjectType: 'account' | 'group';
  subjectId: string;
  label: string;
  handle: string | null;
  subtitle?: string | null;
}

export type ToolDetailAnswer =
  | { success: true; origin: 'builtin_operation'; tool: BuiltinToolEntry }
  | { success: true; origin: 'connector_unit'; connector: ConnectorToolEntry; unit?: ConnectorUnitView };

export type SkillLinkTarget =
  | { origin: 'builtin_operation'; builtinName: string }
  | { origin: 'connector_unit'; serviceId: string; unitRef: string };
