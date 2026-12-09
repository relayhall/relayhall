/**
 * Canonical 8 Tool Areas (Tools Page Amendment v1.6 §2.2, E1128).
 * Single source of truth shared by descriptor validation, human metadata,
 * ToolRegistryService, AccessMapService, and API responses.
 */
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

export function toolAreaInfoOf(area: ToolArea): ToolAreaInfo {
  return TOOL_AREA_INFO.find((entry) => entry.area === area) ?? TOOL_AREA_INFO[TOOL_AREA_INFO.length - 1];
}
