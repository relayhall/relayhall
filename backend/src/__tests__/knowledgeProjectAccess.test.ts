jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));

import crypto from 'crypto';
import type { AuthorizationActor, DelegationActorLink } from '../services/AuthorizationService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import {
  evaluateKnowledgeArms,
  evaluateKnowledgeWriteArms,
  type KnowledgeSourceArmRow,
  type KnowledgeWriteSourceArmRow,
} from '../services/KnowledgeArmEvaluator';
import { recordLifecycleSelection } from '../services/KnowledgeLifecycleExporter';
import * as projectAccess from '../services/KnowledgeProjectAccess';
import {
  admitKnowledgeItem,
  admitKnowledgeItems,
  knowledgeProjectNarrowing,
  narrowingAdmitsUnplacedRead,
  projectCompartmentAdmits,
  readCompartmentPlacement,
  SERVICE_COVERAGE_NARROWING,
} from '../services/KnowledgeProjectNarrowing';
import {
  projectCoveredSources,
  projectCoveredSourcesWithProjects,
  readAccessibleKnowledgeProjects,
  resolveProjectDerivedActor,
} from '../services/KnowledgeProjectAccess';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const CONNECTOR = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';
const TASK = '44444444-4444-4444-8444-444444444444';
const PROJECT_A = '55555555-5555-4555-8555-555555555555';
const PROJECT_B = '66666666-6666-4666-8666-666666666666';

const link = (over: Partial<DelegationActorLink>): DelegationActorLink => ({
  principalId: ACCOUNT,
  kind: 'human',
  role: 'user',
  parentPrincipalId: null,
  boundTaskId: null,
  boundTaskRole: null,
  legacyIdentity: false,
  ownExpression: { scopes: 'parent', objects: 'parent' },
  ...over,
});

const humanActor = (over: Partial<AuthorizationActor> = {}): AuthorizationActor => ({
  principalId: ACCOUNT,
  handle: 'human-member',
  role: 'user',
  scopes: ['knowledge-sources:read', 'knowledge-contents:read', 'knowledge-contents:write'],
  authenticated: true,
  delegation: null,
  ...over,
});

const connectorActor = (
  objects: NonNullable<DelegationActorLink['ownExpression']>['objects'] = 'parent',
  extraFirstLink: Partial<DelegationActorLink> = {},
): AuthorizationActor => ({
  principalId: CONNECTOR,
  handle: 'connector',
  role: null,
  scopes: ['knowledge-sources:read', 'knowledge-contents:read', 'knowledge-contents:write'],
  authenticated: true,
  delegation: {
    links: [
      link({
        principalId: CONNECTOR,
        kind: 'service',
        role: null,
        parentPrincipalId: ACCOUNT,
        ownExpression: { scopes: 'parent', objects },
        ...extraFirstLink,
      }),
      link({ role: 'user' }),
    ],
  },
});

const agentActor = (): AuthorizationActor => ({
  principalId: AGENT,
  handle: 'agent',
  role: null,
  scopes: ['knowledge-contents:read', 'knowledge-contents:write'],
  authenticated: true,
  delegation: {
    links: [
      link({ principalId: AGENT, kind: 'agent', role: null, parentPrincipalId: CONNECTOR, boundTaskId: TASK }),
      link({ principalId: CONNECTOR, kind: 'service', role: null, parentPrincipalId: ACCOUNT }),
      link({ role: 'user' }),
    ],
  },
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('KnowledgeProjectAccess category & actor resolution', () => {
  it('has no category deny-list left: the module exports no category helper', () => {
    // S0a (card 029705b4): the former deny-list of two category names is gone.
    expect(Object.keys(projectAccess).filter((name) => /categor/i.test(name))).toEqual([]);
  });

  it('resolves non-legacy human and non-agent connector chains while rejecting agents and legacy links', () => {
    expect(resolveProjectDerivedActor(humanActor())).toEqual({
      accountId: ACCOUNT,
      parentedLinks: [],
      venueProjectFilterIds: null,
    });
    expect(resolveProjectDerivedActor(humanActor({ authenticated: false }))).toBeNull();
    expect(resolveProjectDerivedActor(agentActor())).toBeNull();

    const legacyConnector = connectorActor('parent', { legacyIdentity: true });
    expect(resolveProjectDerivedActor(legacyConnector)).toBeNull();

    const emptyVenue = connectorActor('parent', { syntheticOboLink: true, venueProjectFilterIds: [] });
    expect(resolveProjectDerivedActor(emptyVenue)).toBeNull();

    const validConnector = connectorActor('parent', {
      syntheticOboLink: true,
      venueProjectFilterIds: [PROJECT_A],
    });
    const resolved = resolveProjectDerivedActor(validConnector);
    expect(resolved?.accountId).toBe(ACCOUNT);
    expect(resolved?.venueProjectFilterIds).toEqual(new Set([PROJECT_A]));
  });
});

describe('KnowledgeProjectAccess source coverage matching', () => {
  it('excludes unexported sources, non-exported accounts/projects, archived board projects, and missing connector caps', async () => {
    const exportedId = crypto.randomUUID();
    const unexportedId = crypto.randomUUID();
    const boardId = crypto.randomUUID();

    recordLifecycleSelection({
      enabled: true,
      sourceId: exportedId,
      sourceConfigVersion: 'v1',
      expectedServiceRevision: 'rev1',
      issuer: 'core',
      actorRef: 'core',
      accountIds: [ACCOUNT],
      projectIds: [PROJECT_A],
      projectGrants: [],
      personalConsents: [],
      keyRef: 'file:/nonexistent',
      kid: 'k',
      outputPath: '/nonexistent/a',
      generationPath: '/nonexistent/b',
    });

    const queryable = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM services')) {
          const requested = Array.isArray(params[0]) ? new Set(params[0].map(String)) : null;
          const all = [
            { id: exportedId, slug: 'ext-exported', status: 'published' },
            { id: unexportedId, slug: 'ext-unexported', status: 'published' },
            { id: boardId, slug: 'board', status: 'published' },
          ];
          return {
            rows: requested ? all.filter((r) => requested.has(r.id)) : all,
          };
        }
        return {
          rows: [
            { id: PROJECT_A, name: 'Active Project', status: 'active' },
            { id: PROJECT_B, name: 'Archived Unexported', status: 'archived' },
          ],
        };
      }),
    };

    const humanMap = await projectCoveredSourcesWithProjects(
      humanActor(),
      [exportedId, unexportedId, boardId],
      queryable,
    );
    expect([...humanMap.keys()].sort()).toEqual([boardId, exportedId].sort());
    expect(humanMap.get(exportedId)).toEqual([{ id: PROJECT_A, name: 'Active Project', status: 'active' }]);
    expect(humanMap.get(boardId)).toEqual([{ id: PROJECT_A, name: 'Active Project', status: 'active' }]);
    expect(humanMap.has(unexportedId)).toBe(false);

    // Connector without service:read cap gets empty coverage
    const noServiceConnector = connectorActor([
      { resourceType: 'project', selectorForm: 'exact', selectorIds: [PROJECT_A], verbs: ['read'] },
    ]);
    expect(await projectCoveredSources(noServiceConnector, [exportedId], queryable)).toEqual(new Set());

    // Connector with service:read cap and project(PROJECT_B) narrowing gets empty coverage for exportedId (which only exports PROJECT_A)
    const wrongProjectConnector = connectorActor([
      { resourceType: 'service', selectorForm: 'exact', selectorIds: [exportedId], verbs: ['read'] },
      { resourceType: 'project', selectorForm: 'exact', selectorIds: [PROJECT_B], verbs: ['read'] },
    ]);
    expect(await projectCoveredSources(wrongProjectConnector, [exportedId], queryable)).toEqual(new Set());

    // Connector with service:read cap and project(PROJECT_A) succeeds
    const validNarrowedConnector = connectorActor([
      { resourceType: 'service', selectorForm: 'exact', selectorIds: [exportedId], verbs: ['read'] },
      { resourceType: 'project', selectorForm: 'exact', selectorIds: [PROJECT_A], verbs: ['read'] },
    ]);
    expect(await projectCoveredSources(validNarrowedConnector, [exportedId], queryable)).toEqual(new Set([exportedId]));

    // Agents always fail closed
    expect(await readAccessibleKnowledgeProjects(agentActor(), queryable)).toEqual([]);
    expect(await projectCoveredSources(agentActor(), [exportedId, boardId], queryable)).toEqual(new Set());
  });
});

describe('KnowledgeArmEvaluator K2 integration', () => {
  const sourceId = crypto.randomUUID();
  const baseRow: KnowledgeWriteSourceArmRow = {
    id: sourceId,
    slug: 'ext-source',
    status: 'published',
    retired_at: null,
    knowledge_query_endpoint: 'https://source.invalid/search',
    knowledge_write_endpoint: 'https://source.invalid/write',
    knowledge_claims_mode: 'asserted',
    knowledge_subject_mode: 'pairwise',
    knowledge_relevant_groups: [],
    descriptor: {
      options: [],
      knowledgeSource: {
        protocol_version: 2,
        compartment_mode: 'dynamic-opaque',
        categories: ['kf:project', 'kf:private'],
        classes: [{ key: 'notes', content: 'docs' }],
        compartments: [],
        write: { protocol_version: 1, kinds: ['note'], door_revision: 2 },
      },
    } as KnowledgeSourceArmRow['descriptor'],
  };

  const makeReq = (actor: AuthorizationActor) => ({
    principal: { id: actor.principalId!, kind: actor.delegation?.links[0]?.kind ?? 'human', status: 'active', parentPrincipalId: actor.delegation?.links[0]?.parentPrincipalId ?? null },
    authorizationActor: actor,
    credentialId: 'cred-1',
    sessionId: null,
    authMethod: 'principal_api_key',
    delegationLinks: actor.delegation?.links,
    scopes: actor.scopes,
  });

  it('marks coverageBasis as project only when projectArm admits and sets service otherwise', async () => {
    jest.spyOn(authorizationRepository, 'authorizedIds').mockResolvedValue(new Set([sourceId]));
    const selSpy = jest.spyOn(authorizationRepository, 'selectorCoveredIds').mockImplementation(
      async (_actor, _type, _ids, _action, _q, options) => (options?.projectArm ? new Set([sourceId]) : new Set()),
    );

    const projectRead = await evaluateKnowledgeArms(makeReq(humanActor()) as never, baseRow);
    expect(projectRead?.coverageBasis).toBe('project');
    expect(selSpy).toHaveBeenCalledTimes(2);

    selSpy.mockResolvedValue(new Set([sourceId]));
    const serviceRead = await evaluateKnowledgeArms(makeReq(humanActor()) as never, baseRow);
    expect(serviceRead?.coverageBasis).toBe('service');
  });

  it('permits write arms under project coverage only when allowProjectCoverage=true and never for agents', async () => {
    jest.spyOn(authorizationRepository, 'authorizedIds').mockResolvedValue(new Set([sourceId]));
    jest.spyOn(authorizationRepository, 'selectorCoveredIds').mockImplementation(
      async (_actor, _type, _ids, _action, _q, options) => (options?.projectArm ? new Set([sourceId]) : new Set()),
    );

    // Non-project write (personal/shared/public/group) refuses
    expect(await evaluateKnowledgeWriteArms(makeReq(humanActor()) as never, baseRow, 'propose', null, 'note', { allowProjectCoverage: false })).toBe('arms');

    // Explicit project write by human succeeds
    const allowedHuman = await evaluateKnowledgeWriteArms(makeReq(humanActor()) as never, baseRow, 'propose', null, 'note', { allowProjectCoverage: true });
    expect(typeof allowedHuman).toBe('object');
    // S0a: the write door learns the basis, to admit only a matched Project's target.
    expect((allowedHuman as { coverageBasis?: string }).coverageBasis).toBe('project');

    // Agent NEVER receives project coverage even when allowProjectCoverage is true
    expect(await evaluateKnowledgeWriteArms(makeReq(agentActor()) as never, baseRow, 'propose', null, 'note', { allowProjectCoverage: true })).toBe('arms');
  });
});

describe('S0a Project-coverage allow-list (card 029705b4)', () => {
  const MATCHED = new Set([PROJECT_A.toLowerCase()]);
  // One row per compartment kind the relay can name, plus the two absent / malformed shapes.
  const table: Array<{ name: string; compartment: Record<string, unknown>; admitted: boolean }> = [
    { name: 'matched Project', compartment: { id: crypto.randomUUID(), kind: 'project', project: PROJECT_A }, admitted: true },
    { name: 'matched Project, upper-case id', compartment: { id: crypto.randomUUID(), kind: 'project', project: PROJECT_A.toUpperCase() }, admitted: true },
    { name: 'unmatched Project', compartment: { id: crypto.randomUUID(), kind: 'project', project: PROJECT_B }, admitted: false },
    { name: 'personal', compartment: { id: crypto.randomUUID(), kind: 'personal' }, admitted: false },
    { name: 'group', compartment: { id: crypto.randomUUID(), kind: 'group' }, admitted: false },
    { name: 'base (shared, sources, public)', compartment: { id: crypto.randomUUID(), kind: 'base' }, admitted: false },
    { name: 'fields missing (wire before S0b)', compartment: { id: crypto.randomUUID(), label: 'Project Alpha' }, admitted: false },
    { name: 'kind project, project missing', compartment: { id: crypto.randomUUID(), kind: 'project' }, admitted: false },
    { name: 'unknown kind', compartment: { id: crypto.randomUUID(), kind: 'shared', project: PROJECT_A }, admitted: false },
    { name: 'base with a project id', compartment: { id: crypto.randomUUID(), kind: 'base', project: PROJECT_A }, admitted: false },
  ];

  it.each(table)('$name -> admitted=$admitted (the pure rule reads no category)', ({ compartment, admitted }) => {
    expect(projectCompartmentAdmits(readCompartmentPlacement(compartment), MATCHED)).toBe(admitted);
  });

  it('reads placement: absent is undefined, malformed is null, valid is lower-cased', () => {
    expect(readCompartmentPlacement({ id: 'x' })).toBeUndefined();
    expect(readCompartmentPlacement('a-string-compartment')).toBeUndefined();
    expect(readCompartmentPlacement({ id: 'x', kind: 'project' })).toBeNull();
    expect(readCompartmentPlacement({ id: 'x', kind: 'personal', project: PROJECT_A })).toBeNull();
    expect(readCompartmentPlacement({ id: 'x', kind: 'nope' })).toBeNull();
    expect(readCompartmentPlacement({ id: 'x', kind: 'project', project: PROJECT_A.toUpperCase() }))
      .toEqual({ kind: 'project', project: PROJECT_A.toLowerCase() });
  });

  it('service coverage admits everything; Project coverage fails closed without a read when nothing is placed in a Project', async () => {
    expect(await admitKnowledgeItem(SERVICE_COVERAGE_NARROWING, undefined)).toBe(true);
    expect(narrowingAdmitsUnplacedRead(SERVICE_COVERAGE_NARROWING)).toBe(true);
    const narrowing = { basis: 'project' as const, matchedProjectIds: jest.fn(async () => MATCHED as ReadonlySet<string>) };
    expect(narrowingAdmitsUnplacedRead(narrowing)).toBe(false);
    expect(await admitKnowledgeItem(narrowing, undefined)).toBe(false);
    expect(await admitKnowledgeItem(narrowing, { kind: 'base' })).toBe(false);
    expect(await admitKnowledgeItems(narrowing, [{ p: undefined }, { p: { kind: 'personal' as const } }], (i) => i.p)).toEqual([]);
    expect(narrowing.matchedProjectIds).not.toHaveBeenCalled();
    const items = table.map((row) => ({ name: row.name, p: readCompartmentPlacement(row.compartment) }));
    const kept = await admitKnowledgeItems(narrowing, items, (i) => i.p);
    expect(kept.map((i) => i.name)).toEqual(['matched Project', 'matched Project, upper-case id']);
    expect(narrowing.matchedProjectIds).toHaveBeenCalledTimes(1);
  });

  it('knowledgeProjectNarrowing matches the Projects the coverage predicate returns for that source, once', async () => {
    const sourceId = crypto.randomUUID();
    const spy = jest.spyOn(projectAccess, 'projectCoveredSourcesWithProjects').mockResolvedValue(
      new Map([[sourceId, [{ id: PROJECT_A, name: 'A', status: 'active' }]]]),
    );
    const req = { authorizationActor: humanActor() } as never;
    expect(knowledgeProjectNarrowing(req, sourceId, { coverageBasis: 'service' })).toBe(SERVICE_COVERAGE_NARROWING);
    expect(knowledgeProjectNarrowing(req, sourceId, null)).toBe(SERVICE_COVERAGE_NARROWING);
    const narrowing = knowledgeProjectNarrowing(req, sourceId, { coverageBasis: 'project' });
    expect(await admitKnowledgeItem(narrowing, { kind: 'project', project: PROJECT_A })).toBe(true);
    expect(await admitKnowledgeItem(narrowing, { kind: 'project', project: PROJECT_B })).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toEqual([sourceId]);
  });
});
