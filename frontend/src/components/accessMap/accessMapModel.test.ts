import { describe, expect, it } from 'vitest';
import {
  ACCESS_MAP_GROUP_CHIP_LIMIT,
  ACCESS_MAP_MAX_EDGES,
  ACCESS_MAP_MAX_HOPS,
  ACCESS_MAP_MAX_NODES,
  ACCESS_MAP_SOFT_RENDER_CAP,
  MAP_FULL_BANNER,
  applyAccessMapPositions,
  applyCategoryNodesToState,
  applyNeighboursResponse,
  applyPathToState,
  buildSimulationOverlayState,
  buildSimulationQueryParams,
  hasConcreteSimulationSubject,
  simulationCategoryHeadline,
  buildAccessMapLayoutInput,
  buildAccessMapSearchParams,
  createEmptyAccessMapState,
  defaultViewMode,
  describeAccessMapFailure,
  applyBranchBatchToState,
  buildBranchNeighboursQuery,
  deriveFallbackBranches,
  foldBranch,
  foldBranchByKey,
  inferEdgeSemantic,
  formatAsOfTime,
  formatLargeCategoryPrompt,
  parseAccessMapSearchParams,
  removeCategoryBranch,
  type AccessMapBranchDTO,
  type MapNodeKind,
  type NeighboursApiResponse,
} from './accessMapModel';
import { PIPELINE_COLUMNS, branchColorGroupOf, kindMetaOf } from './accessMapKindMeta';
import { accessMapNodePageLink } from './accessMapPageLinks';
import {
  TREE_TILE_W_BOTH,
  TREE_TILE_W_SINGLE,
  layoutAccessMapPipeline,
  layoutAccessMapTree,
} from './accessMapPipelineLayout';

function makeNode(
  id: string,
  kind: MapNodeKind = 'group',
  label = id,
  attrs: Record<string, unknown> = {},
) {
  return { id, kind, label, status: 'active', attrs };
}

function makeResp(partial: Omit<NeighboursApiResponse, 'success' | 'evaluatedAt'>): NeighboursApiResponse {
  return {
    success: true,
    evaluatedAt: '2026-11-27T00:00:00Z',
    ...partial,
  };
}

describe('accessMapModel (Permission Map v1.4 / v1.2 carried rules)', () => {
  it('defaults to accessible list view on prefers-reduced-motion or mobile width <= 768px', () => {
    expect(defaultViewMode(true, 1280)).toBe('list');
    expect(defaultViewMode(false, 768)).toBe('list');
    expect(defaultViewMode(false, 375)).toBe('list');
    expect(defaultViewMode(false, 1024)).toBe('canvas');
  });

  it('parses and serializes URL search params cleanly (centre, focus, edges, view)', () => {
    const qs = buildAccessMapSearchParams({
      centre: 'account:11111111-1111-4111-8111-111111111111',
      open: [],
      focus: 'group:22222222-2222-4222-8222-222222222222',
      edges: new Set(['member-of', 'holds-grant']),
      view: 'list',
    });
    const parsed = parseAccessMapSearchParams(qs.toString());
    expect(parsed.centre).toBe('account:11111111-1111-4111-8111-111111111111');
    expect(parsed.focus).toBe('group:22222222-2222-4222-8222-222222222222');
    expect([...(parsed.edges ?? [])]).toEqual(['member-of', 'holds-grant']);
    expect(parsed.view).toBe('list');
  });

  it('enforces 6-hop cap and recursively folds branches while preserving multi-parent nodes', () => {
    let state = createEmptyAccessMapState();
    const seed = makeNode('account:a', 'account', 'Alice');
    const g1 = makeNode('group:g1', 'group', 'G1');
    const g2 = makeNode('group:g2', 'group', 'G2');
    const t1 = makeNode('task:t1', 'task', 'Shared Task');

    state = applyNeighboursResponse(
      state,
      makeResp({
        node: seed,
        nodes: [g1, g2],
        edges: [
          { id: 'e1', kind: 'member-of', from: seed.id, to: g1.id, attrs: {} },
          { id: 'e2', kind: 'member-of', from: seed.id, to: g2.id, attrs: {} },
        ],
        nextCursor: null,
        projection: 'root',
        semantics: 'test',
      }),
      false,
    );
    expect(state.nodes.get(g1.id)?.hop).toBe(1);
    expect(state.nodes.get(g2.id)?.hop).toBe(1);

    state = applyNeighboursResponse(
      state,
      makeResp({
        node: g1,
        nodes: [t1],
        edges: [{ id: 'e3', kind: 'owns', from: g1.id, to: t1.id, attrs: {} }],
        nextCursor: null,
        projection: 'root',
        semantics: 'test',
      }),
      false,
    );
    state = applyNeighboursResponse(
      state,
      makeResp({
        node: g2,
        nodes: [t1],
        edges: [{ id: 'e4', kind: 'owns', from: g2.id, to: t1.id, attrs: {} }],
        nextCursor: null,
        projection: 'root',
        semantics: 'test',
      }),
      false,
    );
    expect(state.nodes.get(t1.id)?.hop).toBe(2);

    const afterFoldG1 = foldBranch(state, g1.id);
    expect(afterFoldG1.nodes.has(t1.id)).toBe(true);
    expect(afterFoldG1.nodes.get(g1.id)?.expanded).toBe(false);

    const afterFoldBoth = foldBranch(afterFoldG1, g2.id);
    expect(afterFoldBoth.nodes.has(t1.id)).toBe(false);

    let deep = createEmptyAccessMapState();
    for (let h = 0; h <= ACCESS_MAP_MAX_HOPS; h += 1) {
      const cur = makeNode(`group:n${h}`, 'group', `N${h}`);
      const nxt = makeNode(`group:n${h + 1}`, 'group', `N${h + 1}`);
      deep = applyNeighboursResponse(
        deep,
        makeResp({
          node: cur,
          nodes: [nxt],
          edges: [{ id: `ed${h}`, kind: 'inherits', from: cur.id, to: nxt.id, attrs: {} }],
          nextCursor: null,
          projection: 'root',
          semantics: 'test',
        }),
        false,
      );
    }
    expect(deep.nodes.has(`group:n${ACCESS_MAP_MAX_HOPS}`)).toBe(true);
    expect(deep.nodes.has(`group:n${ACCESS_MAP_MAX_HOPS + 1}`)).toBe(false);
  });

  it('enforces the 150-node / 400-edge cap and displays MAP_FULL_BANNER without erroring', () => {
    let state = createEmptyAccessMapState();
    const root = makeNode('account:root', 'account', 'Root');
    const manyNodes = Array.from({ length: ACCESS_MAP_MAX_NODES + 10 }, (_, idx) =>
      makeNode(`task:t${idx}`, 'task', `Task ${idx}`),
    );
    const manyEdges = manyNodes.map((n, idx) => ({
      id: `owns:root->t${idx}`,
      kind: 'owns' as const,
      from: root.id,
      to: n.id,
      attrs: {},
    }));
    state = applyNeighboursResponse(
      state,
      makeResp({
        node: root,
        nodes: manyNodes,
        edges: manyEdges,
        nextCursor: null,
        projection: 'root',
        semantics: 'test',
      }),
      false,
    );
    expect(state.nodes.size).toBe(ACCESS_MAP_MAX_NODES);
    expect(state.edges.size).toBeLessThanOrEqual(ACCESS_MAP_MAX_EDGES);
    expect(state.fullReached).toBe(true);
    expect(MAP_FULL_BANNER).toContain('fold a branch');

    const input = buildAccessMapLayoutInput(state);
    expect(input.nodes.length).toBe(ACCESS_MAP_MAX_NODES);
    const updated = applyAccessMapPositions(state, [{ id: root.id, x: 42, y: 84 }]);
    expect(updated.nodes.get(root.id)?.x).toBe(42);
    expect(updated.nodes.get(root.id)?.y).toBe(84);
  });

  it('preserves non-navigable labelOnlySubjects on owner-tier knowledge-compartment nodes', () => {
    const compId = 'knowledge-compartment:p1';
    const state = applyNeighboursResponse(
      createEmptyAccessMapState(),
      makeResp({
        node: makeNode(compId, 'knowledge-compartment', 'Compartment: Proj', { tier: 'owner' }),
        nodes: [],
        edges: [
          {
            id: `knowledge-attached:${compId}->label:g1`,
            kind: 'knowledge-attached',
            from: compId,
            to: 'label:g1',
            attrs: {
              edgeRole: 'compartment-grant',
              navigable: false,
              subject: { subjectKindLabel: 'Group', label: 'Core Eng', operation: 'read', navigable: false },
            },
          },
        ],
        nextCursor: null,
        projection: 'self',
        semantics: 'test',
      }),
      false,
    );
    const entry = state.nodes.get('knowledge-compartment:p1');
    expect(entry?.labelOnlySubjects).toEqual([
      { subjectKindLabel: 'Group', label: 'Core Eng', operation: 'read', navigable: false },
    ]);
  });
});

describe('describeAccessMapFailure (E1233)', () => {
  it('names a timeout as a timeout, never as a refusal, whether the service or the gateway answered', () => {
    const service = describeAccessMapFailure(504, { code: 'ACCESS_MAP_TIMEOUT', message: 'ran out of time' }, 'fallback');
    expect(service.kind).toBe('timeout');
    expect(service.message).toMatch(/^Timed out: .*not a refusal/);
    expect(service.message).not.toMatch(/fails closed/);
    const gateway = describeAccessMapFailure(504, null, 'fallback');
    expect(gateway.kind).toBe('timeout');
  });

  it('keeps the fail-closed evaluation error distinct from a timeout', () => {
    const failed = describeAccessMapFailure(
      503,
      { code: 'ACCESS_MAP_FAILED', message: 'The access map could not evaluate this read; it fails closed' },
      'fallback',
    );
    expect(failed.kind).toBe('evaluation');
    expect(failed.message).toBe('Evaluation failed: The access map could not evaluate this read; it fails closed.');
  });

  it('passes other refusals through with their own text', () => {
    const notFound = describeAccessMapFailure(404, { code: 'ACCESS_MAP_NODE_NOT_FOUND', message: 'Node not found' }, 'fallback');
    expect(notFound).toEqual({ kind: 'request', message: 'Node not found' });
    expect(describeAccessMapFailure(400, null, 'fallback')).toEqual({ kind: 'request', message: 'fallback' });
  });
});

describe('AM2-3 pipeline layout, Group containers, categories & permissions', () => {
  it('places authority roles left-to-right across pipeline columns regardless of seed role (not layout C)', () => {
    const taskSeed = makeNode('task:t1', 'task', 'Deploy Task');
    const grp = makeNode('group:g1', 'group', 'Ops');
    const alice = makeNode('account:a1', 'account', 'Alice');
    const grant = makeNode('grant:gr1', 'grant', 'write on task');
    const area = makeNode('tool-area:tasks', 'tool-area', 'Tools: Tasks');

    let state = applyNeighboursResponse(
      createEmptyAccessMapState(),
      makeResp({
        node: taskSeed,
        nodes: [grp, grant],
        edges: [
          { id: 'owns:g->t', kind: 'owns', from: grp.id, to: taskSeed.id, attrs: {} },
          { id: 'holds-grant:gr->t', kind: 'holds-grant', from: grant.id, to: taskSeed.id, attrs: {} },
        ],
        nextCursor: null,
        projection: 'root',
        semantics: 'test',
      }),
    );
    state = applyNeighboursResponse(
      state,
      makeResp({
        node: grp,
        nodes: [alice, area],
        edges: [
          { id: 'member-of:a->g', kind: 'member-of', from: alice.id, to: grp.id, attrs: {} },
          { id: 'tool-audience:g->area', kind: 'tool-audience', from: grp.id, to: area.id, attrs: {} },
        ],
        nextCursor: null,
        projection: 'root',
        semantics: 'test',
      }),
    );

    const layout = layoutAccessMapPipeline(state);
    expect(PIPELINE_COLUMNS.map((c) => c.id)).toEqual(['principals', 'groups', 'authority', 'scopes', 'objects']);
    const byId = new Map(layout.tiles.map((t) => [t.entry.node.id, t]));
    expect(byId.get(alice.id)!.x).toBeLessThan(byId.get(grp.id)!.x);
    expect(byId.get(grp.id)!.x).toBeLessThan(byId.get(grant.id)!.x);
    expect(byId.get(grant.id)!.x).toBeLessThan(byId.get(area.id)!.x);
    expect(byId.get(area.id)!.x).toBeLessThan(byId.get(taskSeed.id)!.x);
    expect(kindMetaOf('account').tone).toBe('identity');
    expect(kindMetaOf('grant').tone).toBe('authority');
  });

  it('caps Group containers at 8 member chips and derives + N more from server-admitted count (R2)', () => {
    const grp = makeNode('group:g1', 'group', 'Engineering');
    const members = Array.from({ length: 11 }, (_, i) =>
      makeNode(`account:u${i}`, 'account', `User ${String(i).padStart(2, '0')}`),
    );
    const edges = members.map((m) => ({
      id: `member-of:${m.id}->${grp.id}`,
      kind: 'member-of' as const,
      from: m.id,
      to: grp.id,
      attrs: {},
    }));
    const state = applyNeighboursResponse(
      createEmptyAccessMapState(),
      makeResp({ node: grp, nodes: members, edges, nextCursor: null, projection: 'root', semantics: 'test' }),
    );
    const layout = layoutAccessMapPipeline(state, [
      { category: 'member-of', edgeKind: 'member-of', label: 'Members', nodeKinds: ['account'], count: 27, truncatedCount: false },
    ]);
    const grpTile = layout.tiles.find((t) => t.entry.node.id === grp.id);
    expect(grpTile?.groupInfo?.memberChips).toHaveLength(ACCESS_MAP_GROUP_CHIP_LIMIT);
    expect(grpTile?.groupInfo?.admittedTotalCount).toBe(27);
    expect(grpTile?.groupInfo?.overflowCount).toBe(19);
  });

  it('applies soft 2,000-tile cap and folds overflow into MapAggregateCard facts', () => {
    const seed = makeNode('account:alice', 'account', 'Alice');
    const total = ACCESS_MAP_SOFT_RENDER_CAP + 42;
    const reports = Array.from({ length: total }, (_, i) =>
      makeNode(`report:r${i}`, 'report', `Report ${i}`),
    );
    const edges = reports.map((r) => ({
      id: `owns:alice->${r.id}`,
      kind: 'owns' as const,
      from: seed.id,
      to: r.id,
      attrs: {},
    }));
    const state = applyCategoryNodesToState(createEmptyAccessMapState(), seed, reports, edges, null);
    const layout = layoutAccessMapPipeline(state);
    expect(layout.softCapTriggered).toBe(true);
    expect(layout.renderedTileCount).toBe(ACCESS_MAP_SOFT_RENDER_CAP);
    expect(layout.overflowAggregate?.overflowCount).toBe(43);
    expect(layout.overflowAggregate?.facts.label).toBe('+43 more tiles');
  });

  it('closes and removes category-only branches cleanly, formats prompts & as-of timestamps, and gates page links', () => {
    const seed = makeNode('account:alice', 'account', 'Alice');
    const r1 = makeNode('report:r1', 'report', 'Q1 Report');
    const s1 = makeNode('skill:s1', 'skill', 'Deploy Skill');
    let state = applyCategoryNodesToState(
      createEmptyAccessMapState(),
      seed,
      [r1],
      [{ id: 'report-of:a->r1', kind: 'report-of', from: seed.id, to: r1.id, attrs: {} }],
    );
    state = applyCategoryNodesToState(
      state,
      seed,
      [s1],
      [{ id: 'skill-attached:a->s1', kind: 'skill-attached', from: seed.id, to: s1.id, attrs: {} }],
    );
    expect(state.nodes.has(r1.id)).toBe(true);
    expect(state.nodes.has(s1.id)).toBe(true);

    const closed = removeCategoryBranch(state, seed.id, 'report-of');
    expect(closed.nodes.has(r1.id)).toBe(false);
    expect(closed.nodes.has(s1.id)).toBe(true);

    expect(formatLargeCategoryPrompt(2143, false, 'Reports')).toBe(
      'Load 2,143 Reports? Large loads can make the page slow.',
    );
    expect(formatAsOfTime('2026-12-02T03:05:00')).toBe('as of 03:05');

    const admin = { role: 'admin', scopes: ['root'], surfaces: null };
    const member = { role: 'viewer', scopes: ['tasks:read'], surfaces: null };
    expect(accessMapNodePageLink(makeNode('account:u1', 'account', 'Alice'), admin)?.path).toBe('/admin/identities?identity=u1');
    expect(accessMapNodePageLink(makeNode('account:u1', 'account', 'Alice'), member)).toBeNull();
    expect(accessMapNodePageLink(makeNode('group:g1', 'group', 'Ops'), member)).toBeNull();
    expect(accessMapNodePageLink(makeNode('task:t1', 'task', 'Do thing'), member)?.path).toBe('/tasks/t1');
    expect(accessMapNodePageLink(makeNode('phase:p1', 'phase', 'Phase 1', {}), admin)).toBeNull();
    expect(accessMapNodePageLink(makeNode('phase:p1', 'phase', 'Phase 1', { projectId: 'proj1' }), admin)?.path).toBe('/projects/proj1/phases/p1');
    expect(accessMapNodePageLink(makeNode('class:authenticated', 'class', 'Authenticated'), admin)).toBeNull();
  });

  it('AM2-6 applyPathToState merges intermediate path nodes and edges into layout B', () => {
    const alice = makeNode('account:a1', 'account', 'Alice');
    const grp = makeNode('group:g1', 'group', 'Editors');
    const task = makeNode('task:t1', 'task', 'Ship AM2-6');
    const edge1 = { id: 'member-of:account:a1->group:g1', kind: 'member-of' as const, from: alice.id, to: grp.id, attrs: {} };
    const edge2 = { id: 'owns:group:g1->task:t1', kind: 'owns' as const, from: grp.id, to: task.id, attrs: {} };
    const next = applyPathToState(createEmptyAccessMapState(['owns']), {
      nodes: [alice, grp, task],
      edges: [edge1, edge2],
      length: 2,
    });
    expect(next.nodes.has(grp.id)).toBe(true);
    expect(next.nodes.has(task.id)).toBe(true);
    expect(next.edges.has(edge1.id)).toBe(true);
    expect(next.activeEdges.has('member-of')).toBe(true);
    expect(next.focusId).toBe(task.id);
  });

  it('AM2-8 builds simulation query params across all 5 change kinds and lays out dotted links, greyed gained categories & ghost tiles', () => {
    const qsMem = buildSimulationQueryParams({
      changeKind: 'membership',
      groupId: 'g1',
      tier: 'edit',
      candidateId: 'a1',
    });
    expect(qsMem.get('changeKind')).toBe('membership');
    expect(qsMem.get('groupId')).toBe('g1');
    expect(qsMem.get('tier')).toBe('edit');
    expect(qsMem.get('candidateId')).toBe('a1');

    const qsObj = buildSimulationQueryParams({
      changeKind: 'objectRole',
      objectType: 'project',
      objectId: 'p1',
      role: 'manager',
      subjectType: 'group',
      subjectId: 'g1',
    }, { type: 'task', limit: 100, cursor: 'c1' });
    expect(qsObj.get('objectType')).toBe('project');
    expect(qsObj.get('role')).toBe('manager');
    expect(qsObj.get('limit')).toBe('100');
    expect(qsObj.get('cursor')).toBe('c1');

    const qsTool = buildSimulationQueryParams({
      changeKind: 'toolAudience',
      area: 'tasks',
      subjectType: 'account',
      subjectId: 'a1',
    });
    expect(qsTool.get('area')).toBe('tasks');
    expect(qsTool.get('subjectId')).toBe('a1');

    expect(simulationCategoryHeadline('Tasks', 3000, 'delta')).toBe('would gain: Tasks 3,000 +');
    expect(simulationCategoryHeadline('Tasks', 55, 'gives')).toBe('would give: Tasks 55');
    expect(hasConcreteSimulationSubject({ changeKind: 'membership', groupId: 'g1', tier: 'use' })).toBe(false);
    expect(hasConcreteSimulationSubject({ changeKind: 'membership', groupId: 'g1', tier: 'use', candidateId: 'a1' })).toBe(true);

    const seed = makeNode('account:a1', 'account', 'Alice');
    const state = applyNeighboursResponse(
      createEmptyAccessMapState(),
      makeResp({ node: seed, nodes: [], edges: [], nextCursor: null, projection: 'root', semantics: 'test' }),
    );
    const overlay = buildSimulationOverlayState(
      { changeKind: 'membership', groupId: 'g1', tier: 'use', candidateId: 'a1' },
      {
        success: true,
        change: {
          kind: 'membership',
          group: { groupId: 'g1', name: 'Ops Group' },
          tier: 'use',
          candidate: { principalId: 'a1', label: 'Alice', template: 'account' },
        },
        mode: 'delta',
        canApply: true,
        numbersOnly: false,
        perType: [{ type: 'task', count: 2 }],
        actions: ['read', 'write'],
        semantics: 'Active-only',
        evaluatedAt: '2026-12-02T10:00:00Z',
      },
      state.nodes,
    );
    overlay.gainedCategories[0].items = [makeNode('task:t99', 'task', 'Ghost Task 99')];

    const layout = layoutAccessMapPipeline(state, [], 2000, [], overlay);
    expect(layout.tiles.find((t) => t.entry.node.id === 'account:a1')?.simulationRole).toBe('candidate');
    expect(layout.tiles.find((t) => t.entry.node.id === 'group:g1')?.simulationRole).toBe('target');
    const catTile = layout.tiles.find((t) => t.entry.node.id === 'sim-cat:task');
    expect(catTile?.simulationRole).toBe('gained-category');
    expect(catTile?.simulationCategory?.headline).toBe('would gain: Tasks 2');
    expect(layout.tiles.find((t) => t.entry.node.id === 'task:t99')?.simulationRole).toBe('ghost');
    expect(layout.edges.find((e) => e.simulationEdgeKind === 'proposed')?.edge.to).toBe('group:g1');
    expect(layout.edges.filter((e) => e.simulationEdgeKind === 'gain').length).toBeGreaterThanOrEqual(2);
  });
});


describe('Access Map directional branches, shared/cycle folding & tree layout (Item 250-B)', () => {
  it('builds directional neighbour queries with direction, edges, targetKind, limit=10 & cursor', () => {
    const qs = buildBranchNeighboursQuery(
      'account:a1',
      {
        direction: 'out',
        edgeKind: 'member-of',
        targetKind: 'group',
      },
      10,
      'cur-2',
    );
    expect(qs.get('node')).toBe('account:a1');
    expect(qs.get('direction')).toBe('out');
    expect(qs.get('edges')).toBe('member-of');
    expect(qs.get('targetKind')).toBe('group');
    expect(qs.get('limit')).toBe('10');
    expect(qs.get('cursor')).toBe('cur-2');
  });

  it('derives directional fallback branches and distinguishes access vs context semantics', () => {
    const alice = makeNode('account:a1', 'account', 'Alice');
    const branches = deriveFallbackBranches(alice.id, [
      { category: 'member-of', edgeKind: 'member-of', label: 'Member of', nodeKinds: ['group'], count: 2, truncatedCount: false },
      { category: 'report-of', edgeKind: 'report-of', label: 'Reports', nodeKinds: ['report'], count: 3, truncatedCount: false },
    ]);
    expect(branches.map((b) => [b.direction, b.accessSemantic])).toEqual([
      ['out', 'access'],
      ['out', 'context'],
    ]);
    expect(inferEdgeSemantic({ kind: 'report-of', attrs: {} })).toBe('context');
    expect(inferEdgeSemantic({ kind: 'holds-grant', attrs: {} })).toBe('access');
  });

  it('preserves shared entities when one branch folds, removes them when the last branch folds, and lays out in <- centre -> out', () => {
    const alice = makeNode('account:a1', 'account', 'Alice');
    const grp = makeNode('group:g1', 'group', 'Ops');
    const grant = makeNode('grant:gr1', 'grant', 'read on task');
    const task = makeNode('task:t1', 'task', 'Deploy');

    let state = createEmptyAccessMapState();
    state.centreId = alice.id;
    state.focusId = alice.id;
    state.nodes.set(alice.id, {
      node: alice,
      hop: 0,
      parents: new Set(),
      x: 0,
      y: 0,
      expanded: true,
      nextCursor: null,
      labelOnlySubjects: [],
    });

    const b1 = {
      key: `${alice.id}:out:member-of:group`,
      direction: 'out' as const,
      edgeKind: 'member-of' as const,
      targetKind: 'group' as const,
      label: 'Member of',
      description: 'Groups',
      count: 1,
      truncatedCount: false,
      accessSemantic: 'access' as const,
    };
    const b2 = {
      key: `${alice.id}:out:holds-grant:grant`,
      direction: 'out' as const,
      edgeKind: 'holds-grant' as const,
      targetKind: 'grant' as const,
      label: 'Holds grants',
      description: 'Grants',
      count: 1,
      truncatedCount: false,
      accessSemantic: 'access' as const,
    };
    const bShared1 = {
      key: `${grp.id}:out:owns:task`,
      direction: 'out' as const,
      edgeKind: 'owns' as const,
      targetKind: 'task' as const,
      label: 'Owns tasks',
      description: 'Tasks',
      count: 1,
      truncatedCount: false,
      accessSemantic: 'access' as const,
    };
    const bShared2 = {
      key: `${grant.id}:out:holds-grant:task`,
      direction: 'out' as const,
      edgeKind: 'holds-grant' as const,
      targetKind: 'task' as const,
      label: 'Targets',
      description: 'Targets',
      count: 1,
      truncatedCount: false,
      accessSemantic: 'access' as const,
    };
    const bIncoming = {
      key: `${alice.id}:in:report-of:report`,
      direction: 'in' as const,
      edgeKind: 'report-of' as const,
      targetKind: 'report' as const,
      label: 'Reports mentioning',
      description: 'Reports',
      count: 1,
      truncatedCount: false,
      accessSemantic: 'context' as const,
    };
    const rep = makeNode('report:r1', 'report', 'Weekly Ops');

    let branchEdges = new Map<string, Set<string>>();
    const r1 = applyBranchBatchToState(state, branchEdges, b1, alice, [grp], [
      { id: 'e:a->g', kind: 'member-of', from: alice.id, to: grp.id, attrs: {} },
    ]);
    state = r1.state;
    branchEdges = r1.branchEdges;

    const r2 = applyBranchBatchToState(state, branchEdges, b2, alice, [grant], [
      { id: 'e:a->gr', kind: 'holds-grant', from: alice.id, to: grant.id, attrs: {} },
    ]);
    state = r2.state;
    branchEdges = r2.branchEdges;

    const r3 = applyBranchBatchToState(state, branchEdges, bShared1, grp, [task], [
      { id: 'e:g->t', kind: 'owns', from: grp.id, to: task.id, attrs: {} },
    ]);
    state = r3.state;
    branchEdges = r3.branchEdges;

    const r4 = applyBranchBatchToState(state, branchEdges, bShared2, grant, [task], [
      { id: 'e:gr->t', kind: 'holds-grant', from: grant.id, to: task.id, attrs: {} },
    ]);
    state = r4.state;
    branchEdges = r4.branchEdges;

    const rIn = applyBranchBatchToState(state, branchEdges, bIncoming, alice, [rep], [
      { id: 'e:r->a', kind: 'report-of', from: rep.id, to: alice.id, attrs: {} },
    ]);
    state = rIn.state;
    branchEdges = rIn.branchEdges;

    const branchesByNode = new Map<string, readonly AccessMapBranchDTO[]>([
      [alice.id, [bIncoming, b1, b2]],
      [grp.id, [bShared1]],
      [grant.id, [bShared2]],
    ]);
    const tree = layoutAccessMapTree(
      state,
      branchesByNode,
      new Set([b1.key, b2.key, bShared1.key, bShared2.key, bIncoming.key]),
      new Map(),
    );
    const tileById = new Map(tree.tiles.map((t) => [t.entry.node.id, t]));
    // Shared entity task renders once, outgoing to the right of centre, incoming to the left
    expect(tree.tiles.filter((t) => t.entry.node.id === task.id)).toHaveLength(1);
    expect(tileById.get(rep.id)!.x).toBeLessThan(tileById.get(alice.id)!.x);
    expect(tileById.get(alice.id)!.x).toBeLessThan(tileById.get(grp.id)!.x);
    expect(tileById.get(grp.id)!.x).toBeLessThan(tileById.get(task.id)!.x);

    // Folding one path to task keeps task alive via grant -> task
    const fold1 = foldBranchByKey(state, branchEdges, bShared1.key);
    expect(fold1.state.nodes.has(task.id)).toBe(true);
    // Folding the second path removes task cleanly
    const fold2 = foldBranchByKey(fold1.state, fold1.branchEdges, bShared2.key);
    expect(fold2.state.nodes.has(task.id)).toBe(false);
  });

  it('AM2-A9: sizes single vs dual port tiles adaptively and anchors colored edges to exact port rows', () => {
    expect(TREE_TILE_W_BOTH).toBeGreaterThan(TREE_TILE_W_SINGLE);
    expect(branchColorGroupOf('group', 'member-of')).toBe('group');
    expect(branchColorGroupOf('task', 'owns')).toBe('task');
    expect(branchColorGroupOf('report', 'report-of')).toBe('report');

    const alice = makeNode('account:alice', 'account', 'Alice');
    const grp = makeNode('group:eng', 'group', 'Engineering');
    const tsk = makeNode('task:t1', 'task', 'Deploy');
    const rep = makeNode('report:r1', 'report', 'Audit');

    let state = createEmptyAccessMapState();
    state.centreId = alice.id;
    state.focusId = alice.id;
    state.nodes.set(alice.id, {
      node: alice,
      hop: 0,
      parents: new Set(),
      x: 0,
      y: 0,
      expanded: true,
      nextCursor: null,
      labelOnlySubjects: [],
    });
    let branchEdges = new Map<string, Set<string>>();

    const bIn: AccessMapBranchDTO = {
      key: 'in:report-of:report:account:alice',
      direction: 'in',
      edgeKind: 'report-of',
      targetKind: 'report',
      label: 'Reports mentioning',
      description: 'Reports',
      accessSemantic: 'context',
      count: 1,
      truncatedCount: false,
    };
    const bOutGroup: AccessMapBranchDTO = {
      key: 'out:member-of:group:account:alice',
      direction: 'out',
      edgeKind: 'member-of',
      targetKind: 'group',
      label: 'Member of groups',
      description: 'Groups',
      accessSemantic: 'access',
      count: 1,
      truncatedCount: false,
    };
    const bOutTask: AccessMapBranchDTO = {
      key: 'out:owns:task:account:alice',
      direction: 'out',
      edgeKind: 'owns',
      targetKind: 'task',
      label: 'Owned tasks',
      description: 'Tasks',
      accessSemantic: 'access',
      count: 1,
      truncatedCount: false,
    };

    const r1 = applyBranchBatchToState(state, branchEdges, bOutGroup, alice, [grp], [
      { id: 'e:a->g', kind: 'member-of', from: alice.id, to: grp.id, attrs: {} },
    ]);
    state = r1.state;
    branchEdges = r1.branchEdges;
    const r2 = applyBranchBatchToState(state, branchEdges, bOutTask, alice, [tsk], [
      { id: 'e:a->t', kind: 'owns', from: alice.id, to: tsk.id, attrs: {} },
    ]);
    state = r2.state;
    branchEdges = r2.branchEdges;
    const r3 = applyBranchBatchToState(state, branchEdges, bIn, alice, [rep], [
      { id: 'e:r->a', kind: 'report-of', from: rep.id, to: alice.id, attrs: {} },
    ]);
    state = r3.state;
    branchEdges = r3.branchEdges;

    const branchesByNode = new Map<string, readonly AccessMapBranchDTO[]>([
      [alice.id, [bIn, bOutGroup, bOutTask]],
      [grp.id, [{ ...bIn, key: 'in:member-of:account:group:eng', direction: 'in', edgeKind: 'member-of', targetKind: 'account', label: 'Members' }]],
    ]);
    const tree = layoutAccessMapTree(
      state,
      branchesByNode,
      new Set([bIn.key, bOutGroup.key, bOutTask.key]),
      new Map(),
    );
    const tileById = new Map(tree.tiles.map((t) => [t.entry.node.id, t]));
    expect(tileById.get(alice.id)!.w).toBe(TREE_TILE_W_BOTH);
    expect(tileById.get(grp.id)!.w).toBe(TREE_TILE_W_SINGLE);

    const edgeGroup = tree.edges.find((e) => e.edge.id === 'e:a->g')!;
    const edgeTask = tree.edges.find((e) => e.edge.id === 'e:a->t')!;
    const edgeReport = tree.edges.find((e) => e.edge.id === 'e:r->a')!;
    expect(edgeGroup.colorGroup).toBe('group');
    expect(edgeTask.colorGroup).toBe('task');
    expect(edgeReport.colorGroup).toBe('report');
    // Different outgoing branch rows have distinct port-anchored y1 start coordinates on Alice's right edge
    expect(edgeGroup.x1).toBe(tileById.get(alice.id)!.x + tileById.get(alice.id)!.w);
    expect(edgeTask.x1).toBe(tileById.get(alice.id)!.x + tileById.get(alice.id)!.w);
    expect(edgeTask.y1).toBeGreaterThan(edgeGroup.y1);
  });
});
