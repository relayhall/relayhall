import {
  branchKeyOf,
  deriveEdgeTargetKind,
  describeAccessMapBranch,
  describeAccessMapPathHop,
  isAccessSemanticEdge,
} from '../services/AccessMapBranches';
import {
  accessMapService,
  AccessMapError,
  type MapEdgeDTO,
  type MapEdgeKind,
  type MapNodeDTO,
  type MapNodeKind,
  type MapViewerContext,
} from '../services/AccessMapService';
import { accessExplorerService } from '../services/AccessExplorerService';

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

describe('Fix B2: AccessMapService.path bidirectional BFS & pre-filtering', () => {
  const ACC_FANOUT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const GRP_BRIDGE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  const GRT_PROJ = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
  const PRJ_TARGET = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  const PHS_TARGET = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
  const TSK_TARGET = 'ffffffff-ffff-4fff-8fff-fffffffffff1';
  const MID_A = '12121212-1212-4121-8121-121212121211';
  const MID_B = '12121212-1212-4121-8121-121212121212';
  const MID_C = '12121212-1212-4121-8121-121212121213';
  const MID_D = '12121212-1212-4121-8121-121212121214';
  const MID_E = '12121212-1212-4121-8121-121212121215';
  const MID_F = '12121212-1212-4121-8121-121212121216';

  const rootViewerCtx: MapViewerContext = {
    viewer: {
      actor: {
        principalId: ACC_FANOUT,
        accountId: ACC_FANOUT,
        principalKind: 'account',
        role: 'admin',
        scopes: ['root'],
        authenticated: true,
        delegation: null,
      } as never,
      root: true,
      loginSession: true,
    },
    req: {} as never,
    directoryRecord: {} as never,
  };

  const makeNode = (kind: MapNodeKind, rawId: string, label = `${kind}:${rawId.slice(0, 8)}`): MapNodeDTO => ({
    id: `${kind}:${rawId}`,
    kind,
    label,
    status: 'active',
    attrs: {},
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('high-fanout principal -> low-degree task in access mode resolves quickly in < 5 expansions with pre-filtering', async () => {
    const nodes = new Map<string, MapNodeDTO>([
      [`account:${ACC_FANOUT}`, makeNode('account', ACC_FANOUT, 'High Fanout Account')],
      [`group:${GRP_BRIDGE}`, makeNode('group', GRP_BRIDGE, 'Bridge Group')],
      [`grant:${GRT_PROJ}`, makeNode('grant', GRT_PROJ, 'Project Grant')],
      [`project:${PRJ_TARGET}`, makeNode('project', PRJ_TARGET, 'Target Project')],
      [`phase:${PHS_TARGET}`, makeNode('phase', PHS_TARGET, 'Target Phase')],
      [`task:${TSK_TARGET}`, makeNode('task', TSK_TARGET, 'Target Task')],
      ['class:root', makeNode('class', 'root', 'Root Admins')],
    ]);

    const noisyEdges: Array<{ edge: MapEdgeDTO; peerKind: MapNodeKind; peerRawId: string }> = [];
    for (let i = 0; i < 650; i += 1) {
      const gId = `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      nodes.set(`grant:${gId}`, makeNode('grant', gId));
      noisyEdges.push({
        edge: { id: `holds-grant:account:${ACC_FANOUT}->grant:${gId}`, kind: 'holds-grant', from: `account:${ACC_FANOUT}`, to: `grant:${gId}`, attrs: {} },
        peerKind: 'grant',
        peerRawId: gId,
      });
    }

    const graphEdges = new Map<string, Array<{ edge: MapEdgeDTO; peerKind: MapNodeKind; peerRawId: string }>>([
      [`account:${ACC_FANOUT}`, [
        ...noisyEdges,
        // Alphabetically later than holds-grant + includes context-only edge that want(kind) must skip
        { edge: { id: `home-group:account:${ACC_FANOUT}->group:${GRP_BRIDGE}`, kind: 'home-group', from: `account:${ACC_FANOUT}`, to: `group:${GRP_BRIDGE}`, attrs: {} }, peerKind: 'group', peerRawId: GRP_BRIDGE },
        { edge: { id: `member-of:account:${ACC_FANOUT}->group:${GRP_BRIDGE}`, kind: 'member-of', from: `account:${ACC_FANOUT}`, to: `group:${GRP_BRIDGE}`, attrs: {} }, peerKind: 'group', peerRawId: GRP_BRIDGE },
      ]],
      [`group:${GRP_BRIDGE}`, [
        { edge: { id: `holds-grant:group:${GRP_BRIDGE}->grant:${GRT_PROJ}`, kind: 'holds-grant', from: `group:${GRP_BRIDGE}`, to: `grant:${GRT_PROJ}`, attrs: { verb: 'read' } }, peerKind: 'grant', peerRawId: GRT_PROJ },
        { edge: { id: `member-of:account:${ACC_FANOUT}->group:${GRP_BRIDGE}`, kind: 'member-of', from: `account:${ACC_FANOUT}`, to: `group:${GRP_BRIDGE}`, attrs: {} }, peerKind: 'account', peerRawId: ACC_FANOUT },
      ]],
      [`grant:${GRT_PROJ}`, [
        { edge: { id: `holds-grant:group:${GRP_BRIDGE}->grant:${GRT_PROJ}`, kind: 'holds-grant', from: `group:${GRP_BRIDGE}`, to: `grant:${GRT_PROJ}`, attrs: { verb: 'read' } }, peerKind: 'group', peerRawId: GRP_BRIDGE },
        { edge: { id: `holds-grant:grant:${GRT_PROJ}->project:${PRJ_TARGET}`, kind: 'holds-grant', from: `grant:${GRT_PROJ}`, to: `project:${PRJ_TARGET}`, attrs: { verb: 'read' } }, peerKind: 'project', peerRawId: PRJ_TARGET },
      ]],
      [`project:${PRJ_TARGET}`, [
        { edge: { id: `holds-grant:grant:${GRT_PROJ}->project:${PRJ_TARGET}`, kind: 'holds-grant', from: `grant:${GRT_PROJ}`, to: `project:${PRJ_TARGET}`, attrs: { verb: 'read' } }, peerKind: 'grant', peerRawId: GRT_PROJ },
        { edge: { id: `inherits:project:${PRJ_TARGET}->phase:${PHS_TARGET}`, kind: 'inherits', from: `project:${PRJ_TARGET}`, to: `phase:${PHS_TARGET}`, attrs: {} }, peerKind: 'phase', peerRawId: PHS_TARGET },
        { edge: { id: `contains:project:${PRJ_TARGET}->task:${TSK_TARGET}`, kind: 'contains', from: `project:${PRJ_TARGET}`, to: `task:${TSK_TARGET}`, attrs: {} }, peerKind: 'task', peerRawId: TSK_TARGET },
      ]],
      [`phase:${PHS_TARGET}`, [
        { edge: { id: `inherits:project:${PRJ_TARGET}->phase:${PHS_TARGET}`, kind: 'inherits', from: `project:${PRJ_TARGET}`, to: `phase:${PHS_TARGET}`, attrs: {} }, peerKind: 'project', peerRawId: PRJ_TARGET },
        { edge: { id: `inherits:phase:${PHS_TARGET}->task:${TSK_TARGET}`, kind: 'inherits', from: `phase:${PHS_TARGET}`, to: `task:${TSK_TARGET}`, attrs: {} }, peerKind: 'task', peerRawId: TSK_TARGET },
      ]],
      [`task:${TSK_TARGET}`, [
        { edge: { id: `inherits:phase:${PHS_TARGET}->task:${TSK_TARGET}`, kind: 'inherits', from: `phase:${PHS_TARGET}`, to: `task:${TSK_TARGET}`, attrs: {} }, peerKind: 'phase', peerRawId: PHS_TARGET },
        { edge: { id: `board-wide:class:root->task:${TSK_TARGET}`, kind: 'board-wide', from: 'class:root', to: `task:${TSK_TARGET}`, attrs: { classKey: 'root' } }, peerKind: 'class', peerRawId: 'root' },
      ]],
    ]);

    jest.spyOn(accessExplorerService, 'actorFor').mockResolvedValue(rootViewerCtx.viewer.actor);
    jest.spyOn(accessExplorerService, 'verdict').mockResolvedValue([{ action: 'read', allowed: true } as never]);
    const loadSpy = jest.spyOn(accessMapService as any, 'loadAdmittedNode').mockImplementation(
      async (...args: unknown[]) => nodes.get(`${String(args[1])}:${String(args[2])}`) ?? null,
    );
    const downwardSpy = jest.spyOn(accessMapService as any, 'collectDownwardInheritsForPath').mockResolvedValue(undefined);
    const collectSpy = jest.spyOn(accessMapService as any, 'collectNeighbours').mockImplementation(
      async (...args: unknown[]) => {
        const seed = args[1] as { nodeId: string };
        const want = args[3] as (k: MapEdgeKind) => boolean;
        const pushWithEndpoint = args[4] as (edge: MapEdgeDTO, pk: MapNodeKind, pid: string) => Promise<void>;
        for (const item of graphEdges.get(seed.nodeId) ?? []) {
          if (!want(item.edge.kind)) continue;
          await pushWithEndpoint(item.edge, item.peerKind, item.peerRawId);
        }
      },
    );

    const res = await accessMapService.path(rootViewerCtx, {
      from: `account:${ACC_FANOUT}`,
      to: `task:${TSK_TARGET}`,
      mode: 'access',
      limit: 1,
    });

    expect(res.paths).toHaveLength(1);
    expect(res.paths[0].nodes.map((n) => n.id)).toEqual([
      `account:${ACC_FANOUT}`,
      `group:${GRP_BRIDGE}`,
      `grant:${GRT_PROJ}`,
      `project:${PRJ_TARGET}`,
      `phase:${PHS_TARGET}`,
      `task:${TSK_TARGET}`,
    ]);
    // Expanded low-degree task tail FIRST on tie, met in the middle after < 5 expansions!
    expect(collectSpy.mock.calls.length).toBeLessThanOrEqual(5);
    expect((collectSpy.mock.calls[0][1] as { nodeId: string }).nodeId).toBe(`task:${TSK_TARGET}`);
    // Backward expansion on access mode never calls collectDownwardInheritsForPath, and class:root was pre-filtered
    expect(downwardSpy).not.toHaveBeenCalled();
    expect(loadSpy.mock.calls.some((call) => call[1] === 'class')).toBe(false);
    // Excluded edges (home-group, contains) never triggered admissions
    expect(res.paths[0].edges.map((e) => e.kind)).not.toContain('home-group');
    expect(res.paths[0].edges.map((e) => e.kind)).not.toContain('contains');
  });

  test('supports multi-hop relation mode, cycle safety, MAX_HOPS boundary (6 pass / 7 none), edge dedup, and concealed node refusal', async () => {
    const chainIds = [MID_A, MID_B, MID_C, MID_D, MID_E, MID_F];
    const nodes = new Map<string, MapNodeDTO>();
    for (const id of chainIds) nodes.set(`project:${id}`, makeNode('project', id));
    const hiddenId = '12121212-1212-4121-8121-121212121299';
    const concealedMid = makeNode('group', hiddenId);
    void concealedMid;

    const adj = new Map<string, Array<{ edge: MapEdgeDTO; peerKind: MapNodeKind; peerRawId: string }>>([
      [`project:${MID_A}`, [
        // Undirected cycle MID_A <-> MID_B and duplicate edge id
        { edge: { id: 'e1', kind: 'contains', from: `project:${MID_A}`, to: `project:${MID_B}`, attrs: {} }, peerKind: 'project', peerRawId: MID_B },
        { edge: { id: 'e1', kind: 'contains', from: `project:${MID_A}`, to: `project:${MID_B}`, attrs: {} }, peerKind: 'project', peerRawId: MID_B },
      ]],
      [`project:${MID_B}`, [
        { edge: { id: 'e1', kind: 'contains', from: `project:${MID_A}`, to: `project:${MID_B}`, attrs: {} }, peerKind: 'project', peerRawId: MID_A },
        { edge: { id: 'e2', kind: 'contains', from: `project:${MID_B}`, to: `project:${MID_C}`, attrs: {} }, peerKind: 'project', peerRawId: MID_C },
      ]],
      [`project:${MID_C}`, [
        { edge: { id: 'e2', kind: 'contains', from: `project:${MID_B}`, to: `project:${MID_C}`, attrs: {} }, peerKind: 'project', peerRawId: MID_B },
        { edge: { id: 'e3', kind: 'contains', from: `project:${MID_C}`, to: `project:${MID_D}`, attrs: {} }, peerKind: 'project', peerRawId: MID_D },
      ]],
      [`project:${MID_D}`, [
        { edge: { id: 'e3', kind: 'contains', from: `project:${MID_C}`, to: `project:${MID_D}`, attrs: {} }, peerKind: 'project', peerRawId: MID_C },
        { edge: { id: 'e4', kind: 'contains', from: `project:${MID_D}`, to: `project:${MID_E}`, attrs: {} }, peerKind: 'project', peerRawId: MID_E },
      ]],
      [`project:${MID_E}`, [
        { edge: { id: 'e4', kind: 'contains', from: `project:${MID_D}`, to: `project:${MID_E}`, attrs: {} }, peerKind: 'project', peerRawId: MID_D },
        { edge: { id: 'e5', kind: 'contains', from: `project:${MID_E}`, to: `project:${MID_F}`, attrs: {} }, peerKind: 'project', peerRawId: MID_F },
      ]],
      [`project:${MID_F}`, [
        { edge: { id: 'e5', kind: 'contains', from: `project:${MID_E}`, to: `project:${MID_F}`, attrs: {} }, peerKind: 'project', peerRawId: MID_E },
        { edge: { id: 'e6', kind: 'contains', from: `project:${MID_F}`, to: `task:${TSK_TARGET}`, attrs: {} }, peerKind: 'task', peerRawId: TSK_TARGET },
      ]],
      [`task:${TSK_TARGET}`, [
        { edge: { id: 'e6', kind: 'contains', from: `project:${MID_F}`, to: `task:${TSK_TARGET}`, attrs: {} }, peerKind: 'project', peerRawId: MID_F },
        { edge: { id: 'e7', kind: 'contains', from: `task:${TSK_TARGET}`, to: `report:${DEMO_RPT}`, attrs: {} }, peerKind: 'report', peerRawId: DEMO_RPT },
      ]],
      [`report:${DEMO_RPT}`, [
        { edge: { id: 'e7', kind: 'contains', from: `task:${TSK_TARGET}`, to: `report:${DEMO_RPT}`, attrs: {} }, peerKind: 'task', peerRawId: TSK_TARGET },
      ]],
    ]);
    nodes.set(`task:${TSK_TARGET}`, makeNode('task', TSK_TARGET));
    nodes.set(`report:${DEMO_RPT}`, makeNode('report', DEMO_RPT));

    jest.spyOn(accessMapService as any, 'loadAdmittedNode').mockImplementation(
      async (...args: unknown[]) => nodes.get(`${String(args[1])}:${String(args[2])}`) ?? null,
    );
    jest.spyOn(accessMapService as any, 'collectDownwardInheritsForPath').mockResolvedValue(undefined);
    jest.spyOn(accessMapService as any, 'collectNeighbours').mockImplementation(
      async (...args: unknown[]) => {
        const seed = args[1] as { nodeId: string };
        const pushWithEndpoint = args[4] as (edge: MapEdgeDTO, pk: MapNodeKind, pid: string) => Promise<void>;
        for (const item of adj.get(seed.nodeId) ?? []) {
          await pushWithEndpoint(item.edge, item.peerKind, item.peerRawId);
        }
      },
    );

    // 6-hop path succeeds without duplicate nodes or duplicate edges
    const d6 = await accessMapService.path(rootViewerCtx, {
      from: `project:${MID_A}`,
      to: `task:${TSK_TARGET}`,
      mode: 'relation',
      limit: 5,
    });
    expect(d6.paths).toHaveLength(1);
    expect(d6.paths[0].length).toBe(6);
    const nodeIds6 = d6.paths[0].nodes.map((n) => n.id);
    expect(new Set(nodeIds6).size).toBe(nodeIds6.length);

    // 7-hop target exceeds ACCESS_MAP_PATH_MAX_DEPTH (6) -> complete-or-nothing empty response
    const d7 = await accessMapService.path(rootViewerCtx, {
      from: `project:${MID_A}`,
      to: `report:${DEMO_RPT}`,
      mode: 'relation',
    });
    expect(d7.paths).toEqual([]);
    expect(d7.message).toBe('No connection you can see');

    // Concealed intermediate node (MID_D withheld) refuses partial path cleanly
    nodes.delete(`project:${MID_D}`);
    const concealed = await accessMapService.path(rootViewerCtx, {
      from: `project:${MID_A}`,
      to: `task:${TSK_TARGET}`,
      mode: 'relation',
    });
    expect(concealed.paths).toEqual([]);
    expect(concealed.message).toBe('No connection you can see');
  });

  test('W13A: keeps backward-first across multi-hop object DAG, stops after shortest-hop layer, and filters unrelated forward owns', async () => {
    const ACC_HIGH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9';
    const GRP_DIRECT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
    const TSK_DIRECT = 'ffffffff-ffff-4fff-8fff-fffffffffff9';
    const nodes = new Map<string, MapNodeDTO>([
      [`account:${ACC_HIGH}`, makeNode('account', ACC_HIGH, 'High Degree Account')],
      [`group:${GRP_BRIDGE}`, makeNode('group', GRP_BRIDGE, 'Bridge Group')],
      [`group:${GRP_DIRECT}`, makeNode('group', GRP_DIRECT, 'Direct Group')],
      [`grant:${GRT_PROJ}`, makeNode('grant', GRT_PROJ, 'Project Grant')],
      [`project:${PRJ_TARGET}`, makeNode('project', PRJ_TARGET, 'Target Project')],
      [`phase:${PHS_TARGET}`, makeNode('phase', PHS_TARGET, 'Target Phase')],
      [`task:${TSK_TARGET}`, makeNode('task', TSK_TARGET, 'Target Task')],
      [`task:${TSK_DIRECT}`, makeNode('task', TSK_DIRECT, 'Direct Task')],
    ]);

    const noisyOwns: Array<{ edge: MapEdgeDTO; peerKind: MapNodeKind; peerRawId: string }> = [];
    for (let i = 0; i < 400; i += 1) {
      const rId = `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      nodes.set(`report:${rId}`, makeNode('report', rId));
      noisyOwns.push({
        edge: { id: `owns:account:${ACC_HIGH}->report:${rId}`, kind: 'owns', from: `account:${ACC_HIGH}`, to: `report:${rId}`, attrs: {} },
        peerKind: 'report',
        peerRawId: rId,
      });
    }

    const graphEdges = new Map<string, Array<{ edge: MapEdgeDTO; peerKind: MapNodeKind; peerRawId: string }>>([
      [`account:${ACC_HIGH}`, [
        ...noisyOwns,
        { edge: { id: `member-of:account:${ACC_HIGH}->group:${GRP_BRIDGE}`, kind: 'member-of', from: `account:${ACC_HIGH}`, to: `group:${GRP_BRIDGE}`, attrs: {} }, peerKind: 'group', peerRawId: GRP_BRIDGE },
        { edge: { id: `owns:account:${ACC_HIGH}->task:${TSK_DIRECT}`, kind: 'owns', from: `account:${ACC_HIGH}`, to: `task:${TSK_DIRECT}`, attrs: {} }, peerKind: 'task', peerRawId: TSK_DIRECT },
      ]],
      [`group:${GRP_BRIDGE}`, [
        { edge: { id: `holds-grant:group:${GRP_BRIDGE}->grant:${GRT_PROJ}`, kind: 'holds-grant', from: `group:${GRP_BRIDGE}`, to: `grant:${GRT_PROJ}`, attrs: { verb: 'read' } }, peerKind: 'grant', peerRawId: GRT_PROJ },
        { edge: { id: `member-of:account:${ACC_HIGH}->group:${GRP_BRIDGE}`, kind: 'member-of', from: `account:${ACC_HIGH}`, to: `group:${GRP_BRIDGE}`, attrs: {} }, peerKind: 'account', peerRawId: ACC_HIGH },
      ]],
      [`grant:${GRT_PROJ}`, [
        { edge: { id: `holds-grant:group:${GRP_BRIDGE}->grant:${GRT_PROJ}`, kind: 'holds-grant', from: `group:${GRP_BRIDGE}`, to: `grant:${GRT_PROJ}`, attrs: { verb: 'read' } }, peerKind: 'group', peerRawId: GRP_BRIDGE },
        { edge: { id: `holds-grant:grant:${GRT_PROJ}->project:${PRJ_TARGET}`, kind: 'holds-grant', from: `grant:${GRT_PROJ}`, to: `project:${PRJ_TARGET}`, attrs: { verb: 'read' } }, peerKind: 'project', peerRawId: PRJ_TARGET },
      ]],
      [`project:${PRJ_TARGET}`, [
        { edge: { id: `holds-grant:grant:${GRT_PROJ}->project:${PRJ_TARGET}`, kind: 'holds-grant', from: `grant:${GRT_PROJ}`, to: `project:${PRJ_TARGET}`, attrs: { verb: 'read' } }, peerKind: 'grant', peerRawId: GRT_PROJ },
        { edge: { id: `inherits:project:${PRJ_TARGET}->phase:${PHS_TARGET}`, kind: 'inherits', from: `project:${PRJ_TARGET}`, to: `phase:${PHS_TARGET}`, attrs: {} }, peerKind: 'phase', peerRawId: PHS_TARGET },
        // Secondary longer-looking sibling path via direct group grant
        { edge: { id: `holds-grant:group:${GRP_DIRECT}->project:${PRJ_TARGET}`, kind: 'holds-grant', from: `group:${GRP_DIRECT}`, to: `project:${PRJ_TARGET}`, attrs: { verb: 'read' } }, peerKind: 'group', peerRawId: GRP_DIRECT },
      ]],
      [`phase:${PHS_TARGET}`, [
        { edge: { id: `inherits:project:${PRJ_TARGET}->phase:${PHS_TARGET}`, kind: 'inherits', from: `project:${PRJ_TARGET}`, to: `phase:${PHS_TARGET}`, attrs: {} }, peerKind: 'project', peerRawId: PRJ_TARGET },
        { edge: { id: `inherits:phase:${PHS_TARGET}->task:${TSK_TARGET}`, kind: 'inherits', from: `phase:${PHS_TARGET}`, to: `task:${TSK_TARGET}`, attrs: {} }, peerKind: 'task', peerRawId: TSK_TARGET },
      ]],
      // Two incoming edges on task -> backwardLayer hits length 2 before forwardLayer runs
      [`task:${TSK_TARGET}`, [
        { edge: { id: `inherits:phase:${PHS_TARGET}->task:${TSK_TARGET}`, kind: 'inherits', from: `phase:${PHS_TARGET}`, to: `task:${TSK_TARGET}`, attrs: {} }, peerKind: 'phase', peerRawId: PHS_TARGET },
        { edge: { id: `inherits:project:${PRJ_TARGET}->task:${TSK_TARGET}`, kind: 'inherits', from: `project:${PRJ_TARGET}`, to: `task:${TSK_TARGET}`, attrs: {} }, peerKind: 'project', peerRawId: PRJ_TARGET },
      ]],
      [`task:${TSK_DIRECT}`, [
        { edge: { id: `owns:account:${ACC_HIGH}->task:${TSK_DIRECT}`, kind: 'owns', from: `account:${ACC_HIGH}`, to: `task:${TSK_DIRECT}`, attrs: {} }, peerKind: 'account', peerRawId: ACC_HIGH },
      ]],
    ]);

    jest.spyOn(accessExplorerService, 'actorFor').mockResolvedValue(rootViewerCtx.viewer.actor);
    jest.spyOn(accessExplorerService, 'verdict').mockResolvedValue([{ action: 'read', allowed: true } as never]);
    const loadSpy = jest.spyOn(accessMapService as any, 'loadAdmittedNode').mockImplementation(
      async (...args: unknown[]) => nodes.get(`${String(args[1])}:${String(args[2])}`) ?? null,
    );
    jest.spyOn(accessMapService as any, 'collectDownwardInheritsForPath').mockResolvedValue(undefined);
    const collectSpy = jest.spyOn(accessMapService as any, 'collectNeighbours').mockImplementation(
      async (...args: unknown[]) => {
        const seed = args[1] as { nodeId: string };
        const want = args[3] as (k: MapEdgeKind) => boolean;
        const pushWithEndpoint = args[4] as (edge: MapEdgeDTO, pk: MapNodeKind, pid: string) => Promise<void>;
        for (const item of graphEdges.get(seed.nodeId) ?? []) {
          if (!want(item.edge.kind)) continue;
          await pushWithEndpoint(item.edge, item.peerKind, item.peerRawId);
        }
      },
    );

    // 1. Even with limit=3 and backwardLayer branching to length 2, keeps expanding backward-first without ever touching ACC_HIGH forward owns
    const res = await accessMapService.path(rootViewerCtx, {
      from: `account:${ACC_HIGH}`,
      to: `task:${TSK_TARGET}`,
      mode: 'access',
      limit: 3,
    });
    expect(res.paths).toHaveLength(1);
    expect(res.paths[0].nodes.map((n) => n.id)).toEqual([
      `account:${ACC_HIGH}`,
      `group:${GRP_BRIDGE}`,
      `grant:${GRT_PROJ}`,
      `project:${PRJ_TARGET}`,
      `task:${TSK_TARGET}`,
    ]);
    expect(collectSpy.mock.calls.some((call) => (call[1] as { nodeId: string }).nodeId === `account:${ACC_HIGH}`)).toBe(false);
    expect(loadSpy.mock.calls.some((call) => call[1] === 'report')).toBe(false);

    // 2. When backwardLayer yields no path and search moves to forward expansion of ACC_HIGH,
    //    unrelated noisy owns (report:*) are never admitted while direct owns to TSK_DIRECT succeeds
    loadSpy.mockClear();
    collectSpy.mockClear();
    const directRes = await accessMapService.path(rootViewerCtx, {
      from: `account:${ACC_HIGH}`,
      to: `task:${TSK_DIRECT}`,
      mode: 'access',
      limit: 3,
    });
    expect(directRes.paths).toHaveLength(1);
    expect(directRes.paths[0].edges.map((e) => e.id)).toEqual([`owns:account:${ACC_HIGH}->task:${TSK_DIRECT}`]);
    expect(loadSpy.mock.calls.some((call) => call[1] === 'report')).toBe(false);
  });

  test('W13A: preserves 504 ACCESS_MAP_TIMEOUT when 0 paths exist past hardDeadline, but returns found paths cleanly past soft/hard deadline', async () => {
    const ACC_SLOW = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa8';
    const TSK_A = 'ffffffff-ffff-4fff-8fff-fffffffffff7';
    const TSK_B = 'ffffffff-ffff-4fff-8fff-fffffffffff8';
    const nodes = new Map<string, MapNodeDTO>([
      [`account:${ACC_SLOW}`, makeNode('account', ACC_SLOW)],
      [`task:${TSK_A}`, makeNode('task', TSK_A)],
      [`task:${TSK_B}`, makeNode('task', TSK_B)],
      [`group:${GRP_BRIDGE}`, makeNode('group', GRP_BRIDGE)],
    ]);

    jest.spyOn(accessExplorerService, 'actorFor').mockResolvedValue(rootViewerCtx.viewer.actor);
    jest.spyOn(accessExplorerService, 'verdict').mockResolvedValue([{ action: 'read', allowed: true } as never]);
    jest.spyOn(accessMapService as any, 'loadAdmittedNode').mockImplementation(
      async (...args: unknown[]) => nodes.get(`${String(args[1])}:${String(args[2])}`) ?? null,
    );
    jest.spyOn(accessMapService as any, 'collectDownwardInheritsForPath').mockResolvedValue(undefined);
    jest.spyOn(accessMapService as any, 'collectNeighbours').mockImplementation(
      async (...args: unknown[]) => {
        const seed = args[1] as { nodeId: string };
        const pushWithEndpoint = args[4] as (edge: MapEdgeDTO, pk: MapNodeKind, pid: string) => Promise<void>;
        await new Promise((r) => setTimeout(r, 15));
        if (seed.nodeId === `task:${TSK_A}`) {
          await pushWithEndpoint(
            { id: `owns:account:${ACC_SLOW}->task:${TSK_A}`, kind: 'owns', from: `account:${ACC_SLOW}`, to: `task:${TSK_A}`, attrs: {} },
            'account',
            ACC_SLOW,
          );
        }
      },
    );

    // Zero paths found past hardBudgetMs -> throws 504 ACCESS_MAP_TIMEOUT
    await expect(
      accessMapService.path(rootViewerCtx, { from: `account:${ACC_SLOW}`, to: `task:${TSK_B}`, mode: 'access' }, { hardBudgetMs: 5 }),
    ).rejects.toMatchObject({ status: 504, code: 'ACCESS_MAP_TIMEOUT' });

    // 1 path found cleanly even if total work exceeds tiny budget once path #1 exists
    const found = await accessMapService.path(
      rootViewerCtx,
      { from: `account:${ACC_SLOW}`, to: `task:${TSK_A}`, mode: 'access', limit: 3 },
      { hardBudgetMs: 250 },
    );
    expect(found.paths).toHaveLength(1);
    expect(found.paths[0].edges[0].id).toBe(`owns:account:${ACC_SLOW}->task:${TSK_A}`);
  });

  test('W13A-v2: clean backward exhaustion on symmetric task stops in both access and relation modes without flooding 650 principal grants/objects, while preserving home-group relation paths', async () => {
    const ACC_FANOUT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa7';
    const ACC_OTHER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6';
    const GRP_HOME = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb7';
    const PRJ_UNCONN = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc7';
    const PHS_UNCONN = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd7';
    const TSK_UNCONN = 'ffffffff-ffff-4fff-8fff-fffffffffff6';
    const TSK_HOME_REL = 'ffffffff-ffff-4fff-8fff-fffffffffff5';

    const nodes = new Map<string, MapNodeDTO>([
      [`account:${ACC_FANOUT}`, makeNode('account', ACC_FANOUT, 'Fanout Admin')],
      [`account:${ACC_OTHER}`, makeNode('account', ACC_OTHER, 'Other Owner')],
      [`group:${GRP_HOME}`, makeNode('group', GRP_HOME, 'Home Group')],
      [`project:${PRJ_UNCONN}`, makeNode('project', PRJ_UNCONN, 'Unconnected Project')],
      [`phase:${PHS_UNCONN}`, makeNode('phase', PHS_UNCONN, 'Unconnected Phase')],
      [`task:${TSK_UNCONN}`, makeNode('task', TSK_UNCONN, 'Leeds jobs lead')],
      [`task:${TSK_HOME_REL}`, makeNode('task', TSK_HOME_REL, 'Home Group Task')],
    ]);

    const fanoutEdges: Array<{ edge: MapEdgeDTO; peerKind: MapNodeKind; peerRawId: string }> = [
      {
        edge: { id: `home-group:account:${ACC_FANOUT}->group:${GRP_HOME}`, kind: 'home-group', from: `account:${ACC_FANOUT}`, to: `group:${GRP_HOME}`, attrs: {} },
        peerKind: 'group',
        peerRawId: GRP_HOME,
      },
    ];
    for (let i = 0; i < 650; i += 1) {
      const rId = `30000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      nodes.set(`report:${rId}`, makeNode('report', rId));
      fanoutEdges.push({
        edge: { id: `owns:account:${ACC_FANOUT}->report:${rId}`, kind: 'owns', from: `account:${ACC_FANOUT}`, to: `report:${rId}`, attrs: {} },
        peerKind: 'report',
        peerRawId: rId,
      });
    }

    const graphEdges = new Map<string, Array<{ edge: MapEdgeDTO; peerKind: MapNodeKind; peerRawId: string }>>([
      [`account:${ACC_FANOUT}`, fanoutEdges],
      [`account:${ACC_OTHER}`, [
        { edge: { id: `owns:account:${ACC_OTHER}->task:${TSK_UNCONN}`, kind: 'owns', from: `account:${ACC_OTHER}`, to: `task:${TSK_UNCONN}`, attrs: {} }, peerKind: 'task', peerRawId: TSK_UNCONN },
      ]],
      [`group:${GRP_HOME}`, [
        { edge: { id: `owns:group:${GRP_HOME}->task:${TSK_HOME_REL}`, kind: 'owns', from: `group:${GRP_HOME}`, to: `task:${TSK_HOME_REL}`, attrs: {} }, peerKind: 'task', peerRawId: TSK_HOME_REL },
      ]],
      [`project:${PRJ_UNCONN}`, [
        { edge: { id: `owns:account:${ACC_OTHER}->project:${PRJ_UNCONN}`, kind: 'owns', from: `account:${ACC_OTHER}`, to: `project:${PRJ_UNCONN}`, attrs: {} }, peerKind: 'account', peerRawId: ACC_OTHER },
      ]],
      [`phase:${PHS_UNCONN}`, [
        { edge: { id: `inherits:project:${PRJ_UNCONN}->phase:${PHS_UNCONN}`, kind: 'inherits', from: `project:${PRJ_UNCONN}`, to: `phase:${PHS_UNCONN}`, attrs: {} }, peerKind: 'project', peerRawId: PRJ_UNCONN },
      ]],
      [`task:${TSK_UNCONN}`, [
        { edge: { id: `inherits:phase:${PHS_UNCONN}->task:${TSK_UNCONN}`, kind: 'inherits', from: `phase:${PHS_UNCONN}`, to: `task:${TSK_UNCONN}`, attrs: {} }, peerKind: 'phase', peerRawId: PHS_UNCONN },
        { edge: { id: `owns:account:${ACC_OTHER}->task:${TSK_UNCONN}`, kind: 'owns', from: `account:${ACC_OTHER}`, to: `task:${TSK_UNCONN}`, attrs: {} }, peerKind: 'account', peerRawId: ACC_OTHER },
      ]],
      [`task:${TSK_HOME_REL}`, [
        { edge: { id: `owns:group:${GRP_HOME}->task:${TSK_HOME_REL}`, kind: 'owns', from: `group:${GRP_HOME}`, to: `task:${TSK_HOME_REL}`, attrs: {} }, peerKind: 'group', peerRawId: GRP_HOME },
      ]],
    ]);

    jest.spyOn(accessExplorerService, 'actorFor').mockResolvedValue(rootViewerCtx.viewer.actor);
    jest.spyOn(accessExplorerService, 'verdict').mockResolvedValue([]);
    const loadSpy = jest.spyOn(accessMapService as any, 'loadAdmittedNode').mockImplementation(
      async (...args: unknown[]) => nodes.get(`${String(args[1])}:${String(args[2])}`) ?? null,
    );
    jest.spyOn(accessMapService as any, 'collectDownwardInheritsForPath').mockResolvedValue(undefined);
    const collectSpy = jest.spyOn(accessMapService as any, 'collectNeighbours').mockImplementation(
      async (...args: unknown[]) => {
        const seed = args[1] as { nodeId: string };
        const want = args[3] as (k: MapEdgeKind) => boolean;
        const pushWithEndpoint = args[4] as (edge: MapEdgeDTO, pk: MapNodeKind, pid: string) => Promise<void>;
        for (const item of graphEdges.get(seed.nodeId) ?? []) {
          if (!want(item.edge.kind)) continue;
          await pushWithEndpoint(item.edge, item.peerKind, item.peerRawId);
        }
      },
    );

    // 1. Access mode: 0 collectNeighbours calls on ACC_FANOUT and 0 report admissions
    const accessRes = await accessMapService.path(rootViewerCtx, {
      from: `account:${ACC_FANOUT}`,
      to: `task:${TSK_UNCONN}`,
      mode: 'access',
      limit: 3,
    });
    expect(accessRes.paths).toEqual([]);
    expect(accessRes.message).toBe('No connection you can see');
    expect(collectSpy.mock.calls.some((call) => (call[1] as { nodeId: string }).nodeId === `account:${ACC_FANOUT}`)).toBe(false);
    expect(loadSpy.mock.calls.some((call) => call[1] === 'report')).toBe(false);

    // 2. Relation mode (unconnected): only targeted home-group/knowledge-attached probe runs on ACC_FANOUT, 0 noisy report admissions
    collectSpy.mockClear();
    loadSpy.mockClear();
    const relUnconn = await accessMapService.path(rootViewerCtx, {
      from: `account:${ACC_FANOUT}`,
      to: `task:${TSK_UNCONN}`,
      mode: 'relation',
      limit: 3,
    });
    expect(relUnconn.paths).toEqual([]);
    expect(relUnconn.message).toBe('No connection you can see');
    const fanoutCalls = collectSpy.mock.calls.filter((call) => (call[1] as { nodeId: string }).nodeId === `account:${ACC_FANOUT}`);
    expect(fanoutCalls.length).toBeLessThanOrEqual(1);
    for (const call of fanoutCalls) {
      const wantFn = call[3] as (k: MapEdgeKind) => boolean;
      expect(wantFn('owns')).toBe(false);
      expect(wantFn('holds-grant')).toBe(false);
      expect(wantFn('home-group')).toBe(true);
    }
    expect(loadSpy.mock.calls.some((call) => call[1] === 'report')).toBe(false);

    // 3. Relation mode (connected via asymmetric home-group): still finds account -[home-group]-> group -[owns]-> task
    const relHome = await accessMapService.path(rootViewerCtx, {
      from: `account:${ACC_FANOUT}`,
      to: `task:${TSK_HOME_REL}`,
      mode: 'relation',
      limit: 3,
    });
    expect(relHome.paths).toHaveLength(1);
    expect(relHome.paths[0].edges.map((e) => e.kind)).toEqual(['home-group', 'owns']);
  });

  test('W13A-v2: direct 1-hop tier-0 short-circuits without admitting 200 noisy sibling tier-2 candidates', async () => {
    const ACC_OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5';
    const TSK_DIRECT = 'ffffffff-ffff-4fff-8fff-fffffffffff4';
    const nodes = new Map<string, MapNodeDTO>([
      [`account:${ACC_OWNER}`, makeNode('account', ACC_OWNER, 'Owner Account')],
      [`task:${TSK_DIRECT}`, makeNode('task', TSK_DIRECT, 'Direct 1-Hop Task')],
    ]);

    const noisyTaskIncoming: Array<{ edge: MapEdgeDTO; peerKind: MapNodeKind; peerRawId: string }> = [
      {
        edge: { id: `owns:account:${ACC_OWNER}->task:${TSK_DIRECT}`, kind: 'owns', from: `account:${ACC_OWNER}`, to: `task:${TSK_DIRECT}`, attrs: {} },
        peerKind: 'account',
        peerRawId: ACC_OWNER,
      },
    ];
    for (let i = 0; i < 200; i += 1) {
      const gId = `40000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      nodes.set(`grant:${gId}`, makeNode('grant', gId, `Noisy Grant ${i}`));
      noisyTaskIncoming.push({
        edge: { id: `holds-grant:grant:${gId}->task:${TSK_DIRECT}`, kind: 'holds-grant', from: `grant:${gId}`, to: `task:${TSK_DIRECT}`, attrs: { verb: 'read' } },
        peerKind: 'grant',
        peerRawId: gId,
      });
    }

    jest.spyOn(accessExplorerService, 'actorFor').mockResolvedValue(rootViewerCtx.viewer.actor);
    jest.spyOn(accessExplorerService, 'verdict').mockResolvedValue([{ action: 'read', allowed: true } as never]);
    const loadSpy = jest.spyOn(accessMapService as any, 'loadAdmittedNode').mockImplementation(
      async (...args: unknown[]) => nodes.get(`${String(args[1])}:${String(args[2])}`) ?? null,
    );
    const confirmSqlSpy = jest.spyOn(accessMapService as any, 'confirmAndLoadSqlAdmittedObject').mockImplementation(
      async (...args: unknown[]) => nodes.get(`${String(args[1])}:${String(args[2])}`) ?? null,
    );
    jest.spyOn(accessMapService as any, 'collectDownwardInheritsForPath').mockResolvedValue(undefined);
    jest.spyOn(accessMapService as any, 'collectNeighbours').mockImplementation(
      async (...args: unknown[]) => {
        const seed = args[1] as { nodeId: string };
        const pushWithEndpoint = args[4] as (edge: MapEdgeDTO, pk: MapNodeKind, pid: string) => Promise<void>;
        if (seed.nodeId === `task:${TSK_DIRECT}`) {
          for (const item of noisyTaskIncoming) {
            await pushWithEndpoint(item.edge, item.peerKind, item.peerRawId);
          }
        }
      },
    );

    const res = await accessMapService.path(rootViewerCtx, {
      from: `account:${ACC_OWNER}`,
      to: `task:${TSK_DIRECT}`,
      mode: 'access',
      limit: 3,
    });
    expect(res.paths).toHaveLength(1);
    expect(res.paths[0].edges.map((e) => e.id)).toEqual([`owns:account:${ACC_OWNER}->task:${TSK_DIRECT}`]);
    expect(loadSpy.mock.calls.length + confirmSqlSpy.mock.calls.length).toBeLessThan(5);
  });

  test('W16: mode=relation finds multi-hop group->grant->project->phase->task without admitting 300 noisy contains/report-of siblings', async () => {
    const ACC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa11';
    const GRP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb11';
    const GRT = 'cccccccc-cccc-4ccc-8ccc-cccccccccc11';
    const PRJ = 'dddddddd-dddd-4ddd-8ddd-dddddddddd11';
    const PHS = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee11';
    const TSK = 'ffffffff-ffff-4fff-8fff-ffffffffff11';

    const nodes = new Map<string, MapNodeDTO>([
      [`account:${ACC}`, makeNode('account', ACC, 'Alice')],
      [`group:${GRP}`, makeNode('group', GRP, 'Team Group')],
      [`grant:${GRT}`, makeNode('grant', GRT, 'Project Read Grant')],
      [`project:${PRJ}`, makeNode('project', PRJ, 'Busy Project')],
      [`phase:${PHS}`, makeNode('phase', PHS, 'Phase 1')],
      [`task:${TSK}`, makeNode('task', TSK, 'Target Task')],
    ]);

    const busyProjEdges: Array<{ edge: MapEdgeDTO; peerKind: MapNodeKind; peerRawId: string }> = [];
    for (let i = 0; i < 200; i += 1) {
      const siblingTaskId = `91000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      nodes.set(`task:${siblingTaskId}`, makeNode('task', siblingTaskId, `Sibling Task ${i}`));
      busyProjEdges.push({
        edge: { id: `contains:project:${PRJ}->task:${siblingTaskId}`, kind: 'contains', from: `project:${PRJ}`, to: `task:${siblingTaskId}`, attrs: {} },
        peerKind: 'task',
        peerRawId: siblingTaskId,
      });
    }
    for (let i = 0; i < 100; i += 1) {
      const siblingReportId = `92000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      nodes.set(`report:${siblingReportId}`, makeNode('report', siblingReportId, `Sibling Report ${i}`));
      busyProjEdges.push({
        edge: { id: `report-of:project:${PRJ}->report:${siblingReportId}`, kind: 'report-of', from: `project:${PRJ}`, to: `report:${siblingReportId}`, attrs: {} },
        peerKind: 'report',
        peerRawId: siblingReportId,
      });
    }
    busyProjEdges.push(
      { edge: { id: `holds-grant:grant:${GRT}->project:${PRJ}`, kind: 'holds-grant', from: `grant:${GRT}`, to: `project:${PRJ}`, attrs: { verb: 'read' } }, peerKind: 'grant', peerRawId: GRT },
      { edge: { id: `contains:project:${PRJ}->phase:${PHS}`, kind: 'contains', from: `project:${PRJ}`, to: `phase:${PHS}`, attrs: {} }, peerKind: 'phase', peerRawId: PHS },
    );

    const graphEdges = new Map<string, Array<{ edge: MapEdgeDTO; peerKind: MapNodeKind; peerRawId: string }>>([
      [`task:${TSK}`, [
        { edge: { id: `contains:phase:${PHS}->task:${TSK}`, kind: 'contains', from: `phase:${PHS}`, to: `task:${TSK}`, attrs: {} }, peerKind: 'phase', peerRawId: PHS },
      ]],
      [`phase:${PHS}`, [
        { edge: { id: `contains:project:${PRJ}->phase:${PHS}`, kind: 'contains', from: `project:${PRJ}`, to: `phase:${PHS}`, attrs: {} }, peerKind: 'project', peerRawId: PRJ },
        { edge: { id: `contains:phase:${PHS}->task:${TSK}`, kind: 'contains', from: `phase:${PHS}`, to: `task:${TSK}`, attrs: {} }, peerKind: 'task', peerRawId: TSK },
      ]],
      [`project:${PRJ}`, busyProjEdges],
      [`grant:${GRT}`, [
        { edge: { id: `holds-grant:grant:${GRT}->project:${PRJ}`, kind: 'holds-grant', from: `grant:${GRT}`, to: `project:${PRJ}`, attrs: { verb: 'read' } }, peerKind: 'project', peerRawId: PRJ },
        { edge: { id: `holds-grant:group:${GRP}->grant:${GRT}`, kind: 'holds-grant', from: `group:${GRP}`, to: `grant:${GRT}`, attrs: { verb: 'read' } }, peerKind: 'group', peerRawId: GRP },
      ]],
      [`group:${GRP}`, [
        { edge: { id: `holds-grant:group:${GRP}->grant:${GRT}`, kind: 'holds-grant', from: `group:${GRP}`, to: `grant:${GRT}`, attrs: { verb: 'read' } }, peerKind: 'grant', peerRawId: GRT },
        { edge: { id: `member-of:account:${ACC}->group:${GRP}`, kind: 'member-of', from: `account:${ACC}`, to: `group:${GRP}`, attrs: {} }, peerKind: 'account', peerRawId: ACC },
      ]],
    ]);

    const loadSpy = jest.spyOn(accessMapService as any, 'loadAdmittedNode').mockImplementation(
      async (...args: unknown[]) => nodes.get(`${String(args[1])}:${String(args[2])}`) ?? null,
    );
    const confirmSqlSpy = jest.spyOn(accessMapService as any, 'confirmAndLoadSqlAdmittedObject').mockImplementation(
      async (...args: unknown[]) => nodes.get(`${String(args[1])}:${String(args[2])}`) ?? null,
    );
    jest.spyOn(accessMapService as any, 'collectDownwardInheritsForPath').mockResolvedValue(undefined);
    jest.spyOn(accessMapService as any, 'collectNeighbours').mockImplementation(
      async (...args: unknown[]) => {
        const seed = args[1] as { nodeId: string };
        const pushWithEndpoint = args[4] as (edge: MapEdgeDTO, pk: MapNodeKind, pid: string, sqlAdmitted?: boolean) => Promise<void>;
        for (const item of graphEdges.get(seed.nodeId) ?? []) {
          await pushWithEndpoint(item.edge, item.peerKind, item.peerRawId, item.peerKind === 'task' || item.peerKind === 'report' || item.peerKind === 'phase' || item.peerKind === 'project');
        }
      },
    );

    const res = await accessMapService.path(rootViewerCtx, {
      from: `account:${ACC}`,
      to: `task:${TSK}`,
      mode: 'relation',
      limit: 3,
    });
    expect(res.paths).toHaveLength(1);
    expect(res.paths[0].nodes.map((n) => n.id)).toEqual([
      `account:${ACC}`,
      `group:${GRP}`,
      `grant:${GRT}`,
      `project:${PRJ}`,
      `phase:${PHS}`,
      `task:${TSK}`,
    ]);
    expect(loadSpy.mock.calls.some((call) => call[1] === 'report')).toBe(false);
    expect(confirmSqlSpy.mock.calls.some((call) => call[1] === 'report')).toBe(false);
    expect(loadSpy.mock.calls.length + confirmSqlSpy.mock.calls.length).toBeLessThan(12);
  });

  test('W16: mode=relation falls back to deferred sibling report-of edge when Pass 1 finds no structural grant path', async () => {
    const ACC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa22';
    const RPT = '93000000-0000-4000-8000-000000000022';
    const PRJ = 'dddddddd-dddd-4ddd-8ddd-dddddddddd22';
    const TSK = 'ffffffff-ffff-4fff-8fff-ffffffffff22';

    const nodes = new Map<string, MapNodeDTO>([
      [`account:${ACC}`, makeNode('account', ACC, 'Alice')],
      [`report:${RPT}`, makeNode('report', RPT, 'Bridge Report')],
      [`project:${PRJ}`, makeNode('project', PRJ, 'Project')],
      [`task:${TSK}`, makeNode('task', TSK, 'Task')],
    ]);

    const graphEdges = new Map<string, Array<{ edge: MapEdgeDTO; peerKind: MapNodeKind; peerRawId: string }>>([
      [`task:${TSK}`, [
        { edge: { id: `contains:project:${PRJ}->task:${TSK}`, kind: 'contains', from: `project:${PRJ}`, to: `task:${TSK}`, attrs: {} }, peerKind: 'project', peerRawId: PRJ },
      ]],
      [`project:${PRJ}`, [
        { edge: { id: `contains:project:${PRJ}->task:${TSK}`, kind: 'contains', from: `project:${PRJ}`, to: `task:${TSK}`, attrs: {} }, peerKind: 'task', peerRawId: TSK },
        { edge: { id: `report-of:project:${PRJ}->report:${RPT}`, kind: 'report-of', from: `project:${PRJ}`, to: `report:${RPT}`, attrs: {} }, peerKind: 'report', peerRawId: RPT },
      ]],
      [`report:${RPT}`, [
        { edge: { id: `owns:account:${ACC}->report:${RPT}`, kind: 'owns', from: `account:${ACC}`, to: `report:${RPT}`, attrs: {} }, peerKind: 'account', peerRawId: ACC },
        { edge: { id: `report-of:project:${PRJ}->report:${RPT}`, kind: 'report-of', from: `project:${PRJ}`, to: `report:${RPT}`, attrs: {} }, peerKind: 'project', peerRawId: PRJ },
      ]],
    ]);

    jest.spyOn(accessMapService as any, 'loadAdmittedNode').mockImplementation(
      async (...args: unknown[]) => nodes.get(`${String(args[1])}:${String(args[2])}`) ?? null,
    );
    jest.spyOn(accessMapService as any, 'collectDownwardInheritsForPath').mockResolvedValue(undefined);
    jest.spyOn(accessMapService as any, 'collectNeighbours').mockImplementation(
      async (...args: unknown[]) => {
        const seed = args[1] as { nodeId: string };
        const pushWithEndpoint = args[4] as (edge: MapEdgeDTO, pk: MapNodeKind, pid: string) => Promise<void>;
        for (const item of graphEdges.get(seed.nodeId) ?? []) {
          await pushWithEndpoint(item.edge, item.peerKind, item.peerRawId);
        }
      },
    );

    const res = await accessMapService.path(rootViewerCtx, {
      from: `account:${ACC}`,
      to: `task:${TSK}`,
      mode: 'relation',
      limit: 3,
    });
    expect(res.paths).toHaveLength(1);
    expect(res.paths[0].nodes.map((n) => n.id)).toEqual([
      `account:${ACC}`,
      `report:${RPT}`,
      `project:${PRJ}`,
      `task:${TSK}`,
    ]);
  });
});
