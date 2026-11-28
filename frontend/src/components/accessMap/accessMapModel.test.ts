import { describe, expect, it } from 'vitest';
import {
  ACCESS_MAP_MAX_EDGES,
  ACCESS_MAP_MAX_HOPS,
  ACCESS_MAP_MAX_NODES,
  MAP_FULL_BANNER,
  applyAccessMapPositions,
  applyNeighboursResponse,
  buildAccessMapLayoutInput,
  buildAccessMapSearchParams,
  createEmptyAccessMapState,
  defaultViewMode,
  foldBranch,
  parseAccessMapSearchParams,
  type NeighboursApiResponse,
} from './accessMapModel';

function makeNode(
  id: string,
  kind: 'account' | 'group' | 'task' | 'knowledge-compartment' = 'group',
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
