import type { GrantResourceType, GrantVerb } from '../services/GrantService';
import type { AssumedGroupMembership } from './liveStewardCondition';
import type { DelegatedObjectRole, ObjectAccessType } from './objectRoleCondition';
import type { ToolArea } from './toolAreas';

export type SimulationChangeKind =
  | 'membership'
  | 'objectRole'
  | 'grant'
  | 'toolAudience'
  | 'phaseRole';

export interface AssumedMembershipSimulation extends AssumedGroupMembership {
  kind: 'membership';
}

export interface AssumedObjectRoleSimulation {
  kind: 'objectRole';
  objectType: ObjectAccessType;
  objectId: string;
  role: DelegatedObjectRole;
  subjectType: 'account' | 'group';
  subjectId: string;
  candidatePrincipalId: string;
  syntheticBlank?: boolean;
}

export interface AssumedPhaseRoleSimulation {
  kind: 'phaseRole';
  phaseId: string;
  role: DelegatedObjectRole;
  subjectType: 'account' | 'group';
  subjectId: string;
  candidatePrincipalId: string;
  syntheticBlank?: boolean;
}

export interface AssumedGrantSimulation {
  kind: 'grant';
  granteeType: 'principal' | 'group';
  granteeId: string;
  resourceType: GrantResourceType;
  resourceId: string | null;
  verb: GrantVerb;
  candidatePrincipalId: string;
  syntheticBlank?: boolean;
}

export interface AssumedToolAudienceSimulation {
  kind: 'toolAudience';
  area: ToolArea;
  subjectType: 'account' | 'group';
  subjectId: string;
  candidatePrincipalId: string;
  syntheticBlank?: boolean;
}

export type SimulationAssumption =
  | AssumedMembershipSimulation
  | AssumedObjectRoleSimulation
  | AssumedPhaseRoleSimulation
  | AssumedGrantSimulation
  | AssumedToolAudienceSimulation;
