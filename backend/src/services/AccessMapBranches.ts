import type { LabelOnlySubjectDTO, MapEdgeDTO, MapEdgeKind, MapNodeKind } from './AccessMapService';

export type MapBranchDirection = 'in' | 'out';
export type MapAccessSemantic = 'access' | 'context';

export interface AccessMapBranchDTO {
  key: string;
  direction: MapBranchDirection;
  edgeKind: MapEdgeKind;
  targetKind: MapNodeKind;
  label: string;
  description: string;
  count: number;
  truncatedCount: boolean;
  accessSemantic: MapAccessSemantic;
}

export interface AccessMapPathHopDTO {
  edgeId: string;
  fromNodeId: string;
  toNodeId: string;
  edgeKind: MapEdgeKind;
  accessSemantic: MapAccessSemantic;
  label: string;
  description: string;
}

const NODE_KIND_META: Record<MapNodeKind, { singular: string; plural: string }> = {
  account: { singular: 'Account', plural: 'Accounts' },
  connector: { singular: 'Connector', plural: 'Connectors' },
  agent: { singular: 'Agent', plural: 'Agents' },
  grant: { singular: 'Grant', plural: 'Grants' },
  warrant: { singular: 'Warrant', plural: 'Warrants' },
  group: { singular: 'Group', plural: 'Groups' },
  'access-profile': { singular: 'Access Profile', plural: 'Access Profiles' },
  class: { singular: 'Class', plural: 'Classes' },
  project: { singular: 'Project', plural: 'Projects' },
  phase: { singular: 'Phase', plural: 'Phases' },
  task: { singular: 'Task', plural: 'Tasks' },
  report: { singular: 'Report', plural: 'Reports' },
  skill: { singular: 'Skill', plural: 'Skills' },
  blueprint: { singular: 'Blueprint', plural: 'Blueprints' },
  personality: { singular: 'Personality', plural: 'Personalities' },
  service: { singular: 'Service', plural: 'Services' },
  tool: { singular: 'Tool', plural: 'Tools' },
  'tool-area': { singular: 'Tool Area', plural: 'Tool Areas' },
  'knowledge-source': { singular: 'Knowledge Source', plural: 'Knowledge Sources' },
  'knowledge-compartment': { singular: 'Knowledge Compartment', plural: 'Knowledge Compartments' },
  'directory-group-ref': { singular: 'Directory Group', plural: 'Directory Groups' },
  'identity-provider': { singular: 'Identity Provider', plural: 'Identity Providers' },
};

function pluralOf(kind: MapNodeKind): string {
  return NODE_KIND_META[kind].plural;
}

function singularOf(kind: MapNodeKind): string {
  return NODE_KIND_META[kind].singular;
}

export function branchKeyOf(
  nodeId: string,
  direction: MapBranchDirection,
  edgeKind: MapEdgeKind,
  targetKind: MapNodeKind,
): string {
  return `${nodeId}:${direction}:${edgeKind}:${targetKind}`;
}

export function deriveEdgeTargetKind(edge: MapEdgeDTO, seedNodeId: string): MapNodeKind | null {
  if (edge.kind === 'knowledge-attached' && edge.attrs.navigable === false) {
    const subjKind = (edge.attrs.subject as LabelOnlySubjectDTO | undefined)?.subjectKindLabel;
    if (subjKind === 'Group') return 'group';
    if (subjKind === 'Account') return 'account';
  }
  const peerNodeId = edge.from === seedNodeId ? edge.to : edge.from;
  const colonIdx = peerNodeId.indexOf(':');
  if (colonIdx <= 0) return null;
  return peerNodeId.slice(0, colonIdx) as MapNodeKind;
}

function nodeKindFromNodeId(nodeId: string): MapNodeKind | null {
  const colonIdx = nodeId.indexOf(':');
  if (colonIdx <= 0) return null;
  const prefix = nodeId.slice(0, colonIdx);
  return Object.prototype.hasOwnProperty.call(NODE_KIND_META, prefix) ? (prefix as MapNodeKind) : null;
}

export function describeAccessMapBranch(
  seedKind: MapNodeKind,
  direction: MapBranchDirection,
  edgeKind: MapEdgeKind,
  targetKind: MapNodeKind,
  options: { reportsProjectReadEnabled?: boolean } = {},
): { label: string; description: string; accessSemantic: MapAccessSemantic } {
  const reportsProjectRead = options.reportsProjectReadEnabled === true;
  const seedNoun = singularOf(seedKind).toLowerCase();
  const targetPlural = pluralOf(targetKind);
  const targetPluralLower = targetPlural.toLowerCase();
  const targetSingular = singularOf(targetKind);
  const targetSingularLower = targetSingular.toLowerCase();

  switch (edgeKind) {
    case 'member-of':
      return direction === 'in'
        ? { label: 'Members', description: `Accounts that are members of this ${seedNoun}`, accessSemantic: 'access' }
        : { label: 'Member of Groups', description: `Groups this ${seedNoun} belongs to`, accessSemantic: 'access' };
    case 'steward-of':
      return direction === 'in'
        ? { label: 'Stewards', description: `Accounts that steward or own this ${seedNoun}`, accessSemantic: 'access' }
        : { label: 'Steward of Groups', description: `Groups this ${seedNoun} stewards or owns`, accessSemantic: 'access' };
    case 'home-group':
      return {
        label: 'Home group',
        description: `Default home group assigned to this ${seedNoun}`,
        accessSemantic: 'context',
      };
    case 'parent':
      return direction === 'in'
        ? {
          label: `Parent ${targetSingular}`,
          description: `Parent ${targetSingularLower} owning this ${seedNoun}`,
          accessSemantic: 'access',
        }
        : {
          label: targetPlural,
          description: `Child ${targetPluralLower} under this ${seedNoun}`,
          accessSemantic: 'access',
        };
    case 'holds-grant':
      if (seedKind === 'grant') {
        return direction === 'in'
          ? { label: `Grantee ${targetPlural}`, description: `${targetPlural} holding this permission grant`, accessSemantic: 'access' }
          : { label: `Target ${targetPlural}`, description: `${targetPlural} targeted by this permission grant`, accessSemantic: 'access' };
      }
      return direction === 'in'
        ? { label: 'Grants', description: `Direct permission grants targeting this ${seedNoun}`, accessSemantic: 'access' }
        : { label: 'Grants', description: `Direct permission grants held by this ${seedNoun}`, accessSemantic: 'access' };
    case 'minted-under':
      if (seedKind === 'warrant') {
        return direction === 'in'
          ? { label: targetPlural, description: `${targetPlural} holding or minted under this warrant`, accessSemantic: 'access' }
          : { label: `Anchored ${targetPlural}`, description: `${targetPlural} anchored to this warrant`, accessSemantic: 'access' };
      }
      if (direction === 'in') {
        return { label: 'Anchored Warrants', description: `Active warrants anchored to this ${seedNoun}`, accessSemantic: 'access' };
      }
      return {
        label: seedKind === 'agent' ? 'Minted under Warrants' : 'Held Warrants',
        description: seedKind === 'agent'
          ? 'Authority warrants under which this agent was minted or holds'
          : `Active authority warrants held by this ${seedNoun}`,
        accessSemantic: 'access',
      };
    case 'owns':
      return direction === 'in'
        ? { label: `Owner ${targetPlural}`, description: `${targetPlural} owning this ${seedNoun}`, accessSemantic: 'access' }
        : { label: `Owned ${targetPlural}`, description: `${targetPlural} owned by this ${seedNoun}`, accessSemantic: 'access' };
    case 'object-role':
      return direction === 'in'
        ? { label: `${targetSingular} roles`, description: `${targetPlural} holding a direct role on this ${seedNoun}`, accessSemantic: 'access' }
        : { label: `${targetSingular} roles`, description: `Direct roles held on these ${targetPluralLower}`, accessSemantic: 'access' };
    case 'profile-assignee':
      if (seedKind === 'access-profile') {
        return direction === 'in'
          ? { label: `Assigned ${targetPlural}`, description: `${targetPlural} assigned to this access profile`, accessSemantic: 'access' }
          : { label: `Covered ${targetPlural}`, description: `${targetPlural} covered by rules in this access profile`, accessSemantic: 'access' };
      }
      return direction === 'in'
        ? { label: 'Access Profiles', description: `Published access profiles covering this ${seedNoun}`, accessSemantic: 'access' }
        : { label: 'Access Profiles', description: `Published access profiles assigned to this ${seedNoun}`, accessSemantic: 'access' };
    case 'board-wide':
      return direction === 'in'
        ? { label: 'Board-wide access', description: `Board-wide classes able to read this ${seedNoun}`, accessSemantic: 'access' }
        : { label: `Board-wide ${targetPlural}`, description: `${targetPlural} readable by this board-wide class`, accessSemantic: 'access' };
    case 'contains':
      return direction === 'in'
        ? { label: `Parent ${targetSingular}`, description: `Parent ${targetSingularLower} containing this ${seedNoun}`, accessSemantic: 'context' }
        : { label: targetPlural, description: `${targetPlural} contained in this ${seedNoun}`, accessSemantic: 'context' };
    case 'inherits':
      if (direction === 'out') {
        return { label: 'Bound Task context', description: 'Task whose context this bound agent inherits', accessSemantic: 'access' };
      }
      if (targetKind === 'agent') {
        return { label: 'Bound Agents', description: 'Agents bound to inherit context from this task', accessSemantic: 'access' };
      }
      return {
        label: `Inherited from ${targetSingular}`,
        description: `${targetSingular} permissions inherited by this ${seedNoun}`,
        accessSemantic: 'access',
      };
    case 'report-of':
      if (direction === 'out') {
        const isProjectAccess = seedKind === 'project' && reportsProjectRead;
        return {
          label: 'Reports',
          description: isProjectAccess
            ? 'Reports in this project (project read access enabled)'
            : `Reports linked to this ${seedNoun}`,
          accessSemantic: isProjectAccess ? 'access' : 'context',
        };
      }
      if (targetKind === 'project') {
        return {
          label: 'Source Project',
          description: reportsProjectRead
            ? 'Project owning this report (project read access enabled)'
            : 'Project linked to this report',
          accessSemantic: reportsProjectRead ? 'access' : 'context',
        };
      }
      return {
        label: 'Source Tasks',
        description: 'Tasks linked to this report',
        accessSemantic: 'context',
      };
    case 'skill-attached':
      return direction === 'out'
        ? { label: 'Attached Skills', description: 'Skills attached to this project', accessSemantic: 'context' }
        : { label: 'Projects', description: 'Projects using this attached skill', accessSemantic: 'context' };
    case 'tool-audience':
      if (direction === 'in') {
        return targetKind === 'class'
          ? { label: 'Board-wide audience', description: `Board-wide visibility mode for this ${seedNoun}`, accessSemantic: 'access' }
          : { label: `Audience ${targetPlural}`, description: `${targetPlural} included in this ${seedNoun} audience`, accessSemantic: 'access' };
      }
      return targetKind === 'tool-area'
        ? { label: 'Tool Areas', description: `Tool areas whose audience includes this ${seedNoun}`, accessSemantic: 'access' }
        : { label: 'Allowed Tools', description: `Connector tools accessible through this ${seedNoun} audience`, accessSemantic: 'access' };
    case 'linked-to':
      if (seedKind === 'group') {
        return targetKind === 'directory-group-ref'
          ? { label: 'Directory Groups', description: 'External directory group bindings linked to this group', accessSemantic: 'context' }
          : { label: 'Identity Providers', description: 'Identity providers associated with this group', accessSemantic: 'context' };
      }
      if (seedKind === 'directory-group-ref') {
        return direction === 'in'
          ? { label: 'Bound Groups', description: 'RelayHall groups bound to this directory reference', accessSemantic: 'context' }
          : { label: 'Identity Providers', description: 'Identity provider owning this directory reference', accessSemantic: 'context' };
      }
      return { label: targetPlural, description: `${targetPlural} linked to this identity provider`, accessSemantic: 'context' };
    case 'knowledge-attached':
      if (seedKind === 'account') {
        return { label: 'Knowledge writer Groups', description: 'Groups where this account is authorized as a knowledge writer', accessSemantic: 'context' };
      }
      if (seedKind === 'group') {
        return direction === 'in'
          ? { label: 'Knowledge writers', description: 'Accounts authorized as knowledge writers via this group', accessSemantic: 'context' }
          : { label: 'Public knowledge writer', description: 'Knowledge sources where this group is a public writer', accessSemantic: 'context' };
      }
      if (seedKind === 'knowledge-source') {
        if (direction === 'out') {
          return { label: 'Knowledge Compartments', description: 'Project compartments granted under this knowledge source', accessSemantic: 'context' };
        }
        return targetKind === 'group'
          ? { label: 'Public writer Groups', description: 'Groups authorized as public knowledge writers on this source', accessSemantic: 'context' }
          : { label: 'Shared writers', description: 'Accounts authorized as shared knowledge writers on this source', accessSemantic: 'context' };
      }
      return direction === 'in'
        ? { label: 'Knowledge Sources', description: 'Knowledge source enclosing this project compartment', accessSemantic: 'context' }
        : { label: `Compartment ${targetPlural}`, description: `${targetPlural} granted read or write access in this compartment`, accessSemantic: 'access' };
  }
}

export function isAccessSemanticEdge(
  edge: MapEdgeDTO,
  options: { reportsProjectReadEnabled?: boolean } = {},
): boolean {
  const reportsProjectRead = options.reportsProjectReadEnabled === true;
  switch (edge.kind) {
    case 'member-of':
    case 'steward-of':
    case 'parent':
    case 'holds-grant':
    case 'minted-under':
    case 'owns':
    case 'object-role':
    case 'profile-assignee':
    case 'board-wide':
    case 'inherits':
    case 'tool-audience':
      return true;
    case 'report-of':
      return reportsProjectRead && edge.from.startsWith('project:') && edge.to.startsWith('report:');
    case 'knowledge-attached':
      return edge.attrs.edgeRole === 'compartment-grant';
    case 'contains':
    case 'home-group':
    case 'skill-attached':
    case 'linked-to':
    default:
      return false;
  }
}

export function describeAccessMapPathHop(
  edge: MapEdgeDTO,
  options: { reportsProjectReadEnabled?: boolean } = {},
): AccessMapPathHopDTO {
  const fromKind = nodeKindFromNodeId(edge.from) ?? 'account';
  const toKind = deriveEdgeTargetKind(edge, edge.from) ?? nodeKindFromNodeId(edge.to) ?? 'account';
  const branchInfo = describeAccessMapBranch(fromKind, 'out', edge.kind, toKind, options);
  const accessSemantic: MapAccessSemantic = isAccessSemanticEdge(edge, options) ? 'access' : 'context';

  let label = branchInfo.label;
  let description = branchInfo.description;

  switch (edge.kind) {
    case 'member-of':
      label = 'is a member of';
      description = 'Membership inherits the group\'s grants, roles, and access profiles';
      break;
    case 'steward-of':
      label = 'stewards';
      description = 'Stewardship confers group management authority';
      break;
    case 'home-group':
      label = 'has home group';
      description = 'Home group context link (exploration only)';
      break;
    case 'parent':
      label = 'owns credential';
      description = 'Parent principal ownership link';
      break;
    case 'holds-grant': {
      const verb = typeof edge.attrs.verb === 'string' ? edge.attrs.verb : null;
      if (edge.from.startsWith('grant:')) {
        label = verb ? `grants ${verb} on` : 'targets';
        description = verb ? `Permission grant conferring '${verb}' access` : 'Permission grant target';
      } else {
        label = verb ? `holds ${verb} grant` : 'holds grant';
        description = verb ? `Direct permission grant for '${verb}'` : 'Direct permission grant';
      }
      break;
    }
    case 'minted-under':
      if (edge.attrs.role === 'anchor') {
        label = 'anchored to';
        description = 'Warrant anchor bounding authority to this resource';
      } else if (edge.attrs.role === 'holder') {
        label = 'holds warrant';
        description = 'Active warrant held by this principal';
      } else {
        label = 'minted under';
        description = 'Agent minted under this active authority warrant';
      }
      break;
    case 'owns':
      label = 'owns';
      description = 'Object ownership grants full authority';
      break;
    case 'object-role': {
      const role = typeof edge.attrs.role === 'string' ? edge.attrs.role : null;
      label = role ? `holds ${role} role on` : 'holds role on';
      description = role ? `Direct '${role}' object role` : 'Direct object role';
      break;
    }
    case 'profile-assignee': {
      const form = typeof edge.attrs.selectorForm === 'string' ? edge.attrs.selectorForm : null;
      const verbs = Array.isArray(edge.attrs.verbs) ? edge.attrs.verbs.map(String).join(', ') : null;
      if (edge.from.startsWith('access-profile:')) {
        label = verbs ? `covers (${verbs})` : 'covers';
        description = form ? `Access profile rule (${form}${verbs ? `: ${verbs}` : ''})` : 'Access profile rule coverage';
      } else {
        label = 'assigned access profile';
        description = 'Published access profile assignment';
      }
      break;
    }
    case 'board-wide':
      label = 'board-wide access to';
      description = 'Board-wide visibility or administrator class access';
      break;
    case 'contains':
      label = 'contains';
      description = 'Structural containment (exploration only; does not itself grant access)';
      break;
    case 'inherits':
      label = edge.attrs.role === 'bound-task-context' ? 'bound to task context' : 'extends access to';
      description = edge.attrs.role === 'bound-task-context'
        ? 'Bound task context inherited by the agent'
        : 'Inherited permission flow from parent project or restricted phase';
      break;
    case 'report-of':
      label = accessSemantic === 'access' ? 'publishes (project read access)' : 'publishes';
      description = accessSemantic === 'access'
        ? 'Project read access extends to linked report'
        : 'Report linkage (exploration only)';
      break;
    case 'skill-attached':
      label = 'attaches skill';
      description = 'Attached skill link (exploration only)';
      break;
    case 'tool-audience': {
      const note = typeof edge.attrs.note === 'string' ? edge.attrs.note : null;
      label = 'grants tool audience to';
      description = note ?? 'Tool or tool area audience admission';
      break;
    }
    case 'linked-to':
      label = 'linked to';
      description = 'Directory group / identity provider link (exploration only)';
      break;
    case 'knowledge-attached':
      if (edge.attrs.edgeRole === 'compartment-grant') {
        const op = typeof edge.attrs.operation === 'string' ? edge.attrs.operation : 'read';
        label = `grants compartment ${op} to`;
        description = `Knowledge compartment ${op} grant`;
      } else if (edge.attrs.edgeRole === 'compartment') {
        label = 'exposes compartment';
        description = 'Knowledge source compartment link (exploration only)';
      } else {
        label = 'knowledge writer on';
        description = 'Knowledge writer designation';
      }
      break;
  }

  return {
    edgeId: edge.id,
    fromNodeId: edge.from,
    toNodeId: edge.to,
    edgeKind: edge.kind,
    accessSemantic,
    label,
    description,
  };
}
