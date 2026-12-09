import {
  branchKeyOf,
  deriveEdgeTargetKind,
  describeAccessMapBranch,
  describeAccessMapPathHop,
  isAccessSemanticEdge,
} from '../services/AccessMapBranches';
import { accessMapService, AccessMapError, type MapViewerContext } from '../services/AccessMapService';

const DEMO_ACC = '11111111-1111-4111-8111-111111111111';
const DEMO_GRP = '22222222-2222-4222-8222-222222222222';
const DEMO_PRJ = '33333333-3333-4333-8333-333333333333';
const DEMO_TSK = '44444444-4444-4444-8444-444444444444';
const DEMO_RPT = '55555555-5555-4555-8555-555555555555';
const DEMO_CMP = '66666666-6666-4666-8666-666666666666';

const dummyViewerCtx: MapViewerContext = {
  viewer: {
    actor: {
      principalId: DEMO_ACC,
      accountId: DEMO_ACC,
      principalKind: 'account',
      role: 'operator',
      authMode: 'login_session',
      scopes: ['principals:read', 'projects:read', 'tasks:read', 'reports:read'],
    } as never,
    root: false,
    loginSession: true,
  },
  req: {} as never,
  directoryRecord: {} as never,
};

describe('AccessMapBranches metadata and filtering contracts', () => {
  test('branchKeyOf produces deterministic seed:direction:edgeKind:targetKind keys', () => {
    expect(branchKeyOf(`account:${DEMO_ACC}`, 'out', 'member-of', 'group')).toBe(
      `account:${DEMO_ACC}:out:member-of:group`,
    );
  });

  test('deriveEdgeTargetKind resolves normal edges and non-root compartment label chips', () => {
    const memberEdge = {
      id: 'm1',
      kind: 'member-of' as const,
      from: `account:${DEMO_ACC}`,
      to: `group:${DEMO_GRP}`,
      attrs: {},
    };
    expect(deriveEdgeTargetKind(memberEdge, `account:${DEMO_ACC}`)).toBe('group');
    expect(deriveEdgeTargetKind(memberEdge, `group:${DEMO_GRP}`)).toBe('account');

    const maskedOwnerGroupEdge = {
      id: 'ka1',
      kind: 'knowledge-attached' as const,
      from: `knowledge-compartment:${DEMO_CMP}`,
      to: `label:${DEMO_GRP}`,
      attrs: {
        edgeRole: 'compartment-grant',
        navigable: false,
        subject: { subjectKindLabel: 'Group' },
      },
    };
    expect(deriveEdgeTargetKind(maskedOwnerGroupEdge, `knowledge-compartment:${DEMO_CMP}`)).toBe('group');

    const maskedOwnerAccountEdge = {
      id: 'ka2',
      kind: 'knowledge-attached' as const,
      from: `knowledge-compartment:${DEMO_CMP}`,
      to: `label:${DEMO_ACC}`,
      attrs: {
        edgeRole: 'compartment-grant',
        navigable: false,
        subject: { subjectKindLabel: 'Account' },
      },
    };
    expect(deriveEdgeTargetKind(maskedOwnerAccountEdge, `knowledge-compartment:${DEMO_CMP}`)).toBe('account');
  });

  test('multi-relationship and multi-target branches receive distinct descriptive labels and semantics', () => {
    const groupMembers = describeAccessMapBranch('group', 'in', 'member-of', 'account');
    const groupStewards = describeAccessMapBranch('group', 'in', 'steward-of', 'account');
    expect(groupMembers.label).not.toBe(groupStewards.label);
    expect(groupMembers.accessSemantic).toBe('access');
    expect(groupStewards.accessSemantic).toBe('access');

    const taskParentPhase = describeAccessMapBranch('task', 'in', 'contains', 'phase');
    const taskParentProject = describeAccessMapBranch('task', 'in', 'contains', 'project');
    const taskInheritsProject = describeAccessMapBranch('task', 'in', 'inherits', 'project');
    expect(taskParentPhase.label).not.toBe(taskParentProject.label);
    expect(taskParentProject.label).not.toBe(taskInheritsProject.label);
    expect(taskParentProject.accessSemantic).toBe('context');
    expect(taskInheritsProject.accessSemantic).toBe('access');

    const reportProjectOff = describeAccessMapBranch('report', 'in', 'report-of', 'project', {
      reportsProjectReadEnabled: false,
    });
    const reportProjectOn = describeAccessMapBranch('report', 'in', 'report-of', 'project', {
      reportsProjectReadEnabled: true,
    });
    const reportTasks = describeAccessMapBranch('report', 'in', 'report-of', 'task', {
      reportsProjectReadEnabled: true,
    });
    expect(reportProjectOff.accessSemantic).toBe('context');
    expect(reportProjectOn.accessSemantic).toBe('access');
    expect(reportTasks.accessSemantic).toBe('context');
    expect(reportProjectOn.label).not.toBe(reportTasks.label);

    const agentHomeGroup = describeAccessMapBranch('agent', 'out', 'home-group', 'group');
    expect(agentHomeGroup.accessSemantic).toBe('context');
  });

  test('describeAccessMapPathHop distinguishes access vs context edges accurately', () => {
    const containsEdge = {
      id: `contains:project:${DEMO_PRJ}->task:${DEMO_TSK}`,
      kind: 'contains' as const,
      from: `project:${DEMO_PRJ}`,
      to: `task:${DEMO_TSK}`,
      attrs: {},
    };
    expect(isAccessSemanticEdge(containsEdge, { reportsProjectReadEnabled: true })).toBe(false);
    const containsHop = describeAccessMapPathHop(containsEdge, { reportsProjectReadEnabled: true });
    expect(containsHop.accessSemantic).toBe('context');
    expect(containsHop.label).toBe('contains');

    const reportProjectEdge = {
      id: `report-of:project:${DEMO_PRJ}->report:${DEMO_RPT}`,
      kind: 'report-of' as const,
      from: `project:${DEMO_PRJ}`,
      to: `report:${DEMO_RPT}`,
      attrs: {},
    };
    expect(describeAccessMapPathHop(reportProjectEdge, { reportsProjectReadEnabled: false }).accessSemantic).toBe(
      'context',
    );
    expect(describeAccessMapPathHop(reportProjectEdge, { reportsProjectReadEnabled: true }).accessSemantic).toBe(
      'access',
    );

    const compartmentGrantEdge = {
      id: 'ka-grant',
      kind: 'knowledge-attached' as const,
      from: `knowledge-compartment:${DEMO_CMP}`,
      to: `group:${DEMO_GRP}`,
      attrs: { edgeRole: 'compartment-grant', operation: 'write' },
    };
    const grantHop = describeAccessMapPathHop(compartmentGrantEdge);
    expect(grantHop.accessSemantic).toBe('access');
    expect(grantHop.label).toContain('write');

    const compartmentLinkEdge = {
      id: 'ka-comp',
      kind: 'knowledge-attached' as const,
      from: `knowledge-source:${DEMO_CMP}`,
      to: `knowledge-compartment:${DEMO_CMP}`,
      attrs: { edgeRole: 'compartment' },
    };
    expect(describeAccessMapPathHop(compartmentLinkEdge).accessSemantic).toBe('context');
  });

  test('AccessMapService.neighbours validates direction and targetKind parameters strictly', async () => {
    await expect(
      accessMapService.neighbours(dummyViewerCtx, {
        node: `account:${DEMO_ACC}`,
        direction: 'sideways',
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_ACCESS_MAP_QUERY',
    });

    await expect(
      accessMapService.neighbours(dummyViewerCtx, {
        node: `account:${DEMO_ACC}`,
        targetKind: 'not-a-kind',
      }),
    ).rejects.toBeInstanceOf(AccessMapError);
  });
});
