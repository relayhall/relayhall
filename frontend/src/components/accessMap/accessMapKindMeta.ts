import {
  AppWindow,
  Award,
  Bot,
  Building2,
  CheckSquare,
  Compass,
  Cpu,
  Database,
  FileText,
  FolderKanban,
  Globe,
  Hammer,
  KeyRound,
  Layers,
  Lock,
  Plug,
  Server,
  Shield,
  SlidersHorizontal,
  Sparkles,
  User,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { MapEdgeKind, MapNodeKind } from './accessMapModel';

export type AccessMapKindTone =
  | 'identity'
  | 'group'
  | 'authority'
  | 'scope'
  | 'knowledge'
  | 'work'
  | 'tool';

export type AccessMapBranchColorGroup =
  | 'connector'
  | 'group'
  | 'grant'
  | 'project'
  | 'task'
  | 'report'
  | 'capability'
  | 'account';

export const ACCESS_MAP_BRANCH_COLOR_GROUPS: readonly AccessMapBranchColorGroup[] = [
  'connector',
  'group',
  'grant',
  'project',
  'task',
  'report',
  'capability',
  'account',
];

export function branchColorGroupOf(
  targetKind: MapNodeKind | null,
  edgeKind?: MapEdgeKind,
): AccessMapBranchColorGroup {
  if (targetKind === 'connector' || targetKind === 'service' || targetKind === 'identity-provider') {
    return 'connector';
  }
  if (
    targetKind === 'group'
    || targetKind === 'access-profile'
    || targetKind === 'class'
    || edgeKind === 'member-of'
    || edgeKind === 'board-wide'
  ) {
    return 'group';
  }
  if (
    targetKind === 'grant'
    || targetKind === 'warrant'
    || edgeKind === 'holds-grant'
    || edgeKind === 'object-role'
    || edgeKind === 'minted-under'
  ) {
    return 'grant';
  }
  if (targetKind === 'project' || targetKind === 'phase' || edgeKind === 'contains') {
    return 'project';
  }
  if (targetKind === 'task') {
    return 'task';
  }
  if (targetKind === 'report' || edgeKind === 'report-of') {
    return 'report';
  }
  if (
    targetKind === 'blueprint'
    || targetKind === 'skill'
    || targetKind === 'tool'
    || targetKind === 'tool-area'
    || targetKind === 'knowledge-compartment'
    || targetKind === 'knowledge-source'
    || targetKind === 'personality'
  ) {
    return 'capability';
  }
  return 'account';
}

export interface AccessMapKindMeta {
  kind: MapNodeKind;
  label: string;
  columnIndex: 0 | 1 | 2 | 3 | 4;
  tone: AccessMapKindTone;
  icon: LucideIcon;
}

export interface PipelineColumnSpec {
  index: 0 | 1 | 2 | 3 | 4;
  id: string;
  title: string;
  subtitle: string;
}

/**
 * Pipeline columns ordered strictly left -> right by role in the authority chain
 * (Ratified AM2 design §3 / E1269). Not layout C (centre-out radial lanes).
 */
export const PIPELINE_COLUMNS: readonly PipelineColumnSpec[] = [
  { index: 0, id: 'principals', title: 'Principals & identity', subtitle: 'Accounts, connectors, agents & identity sources' },
  { index: 1, id: 'groups', title: 'Groups', subtitle: 'Group containers & admitted members' },
  { index: 2, id: 'authority', title: 'Authority rules', subtitle: 'Grants, warrants & access profiles' },
  { index: 3, id: 'scopes', title: 'Areas & compartments', subtitle: 'Tool areas, knowledge & services' },
  { index: 4, id: 'objects', title: 'Objects & tools', subtitle: 'Projects, tasks, reports, skills & tools' },
];

export const ACCESS_MAP_KIND_META: Readonly<Record<MapNodeKind, AccessMapKindMeta>> = {
  account: { kind: 'account', label: 'Account', columnIndex: 0, tone: 'identity', icon: User },
  connector: { kind: 'connector', label: 'Connector', columnIndex: 0, tone: 'identity', icon: Plug },
  agent: { kind: 'agent', label: 'Agent', columnIndex: 0, tone: 'identity', icon: Bot },
  class: { kind: 'class', label: 'Class', columnIndex: 0, tone: 'identity', icon: Shield },
  'identity-provider': { kind: 'identity-provider', label: 'Identity provider', columnIndex: 0, tone: 'identity', icon: Globe },
  'directory-group-ref': { kind: 'directory-group-ref', label: 'Directory group', columnIndex: 0, tone: 'identity', icon: Building2 },
  group: { kind: 'group', label: 'Group', columnIndex: 1, tone: 'group', icon: Users },
  grant: { kind: 'grant', label: 'Grant', columnIndex: 2, tone: 'authority', icon: KeyRound },
  warrant: { kind: 'warrant', label: 'Warrant', columnIndex: 2, tone: 'authority', icon: Award },
  'access-profile': { kind: 'access-profile', label: 'Access profile', columnIndex: 2, tone: 'authority', icon: SlidersHorizontal },
  'tool-area': { kind: 'tool-area', label: 'Tool area', columnIndex: 3, tone: 'scope', icon: AppWindow },
  'knowledge-compartment': { kind: 'knowledge-compartment', label: 'Compartment', columnIndex: 3, tone: 'knowledge', icon: Lock },
  'knowledge-source': { kind: 'knowledge-source', label: 'Knowledge source', columnIndex: 3, tone: 'knowledge', icon: Database },
  service: { kind: 'service', label: 'Service', columnIndex: 3, tone: 'tool', icon: Server },
  project: { kind: 'project', label: 'Project', columnIndex: 4, tone: 'work', icon: FolderKanban },
  phase: { kind: 'phase', label: 'Phase', columnIndex: 4, tone: 'work', icon: Layers },
  task: { kind: 'task', label: 'Task', columnIndex: 4, tone: 'work', icon: CheckSquare },
  report: { kind: 'report', label: 'Report', columnIndex: 4, tone: 'work', icon: FileText },
  skill: { kind: 'skill', label: 'Skill', columnIndex: 4, tone: 'work', icon: Sparkles },
  blueprint: { kind: 'blueprint', label: 'Blueprint', columnIndex: 4, tone: 'work', icon: Compass },
  personality: { kind: 'personality', label: 'Personality', columnIndex: 4, tone: 'work', icon: Cpu },
  tool: { kind: 'tool', label: 'Tool', columnIndex: 4, tone: 'tool', icon: Hammer },
};

export function kindMetaOf(kind: MapNodeKind): AccessMapKindMeta {
  return ACCESS_MAP_KIND_META[kind] ?? {
    kind,
    label: kind,
    columnIndex: 4,
    tone: 'work',
    icon: FileText,
  };
}
