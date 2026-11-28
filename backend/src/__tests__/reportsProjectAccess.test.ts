jest.mock('../mcp/inProcess', () => ({ dispatchInProcess: jest.fn() }));

import { dispatchInProcess } from '../mcp/inProcess';
import { MCP_TOOLS } from '../mcp/registry';
import {
  AuthorizationActor,
  AuthorizationGrant,
  AuthorizationService,
  DelegationActorLink,
  isReportsProjectAccessEnabled,
  resetReportsProjectAccessOverrides,
  setReportsProjectAccessEnabled,
  setReportsProjectAccessMethodOverride,
} from '../services/AuthorizationService';
import { authorizationRepository, mapResource } from '../services/AuthorizationRepository';

const dispatch = dispatchInProcess as jest.MockedFunction<typeof dispatchInProcess>;

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';
const CONNECTOR_A = '33333333-3333-4333-8333-333333333333';
const AGENT_A = '44444444-4444-4444-8444-444444444444';
const GROUP_1 = '55555555-5555-4555-8555-555555555555';
const PROJECT_1 = '66666666-6666-4666-8666-666666666666';
const REPORT_1 = '88888888-8888-4888-8888-888888888888';
const TASK_1 = '99999999-9999-4999-8999-999999999999';
const REPORTS_READER_ID = '00000000-0000-0000-0000-000000000002';

function makeActor(overrides: Partial<AuthorizationActor> = {}): AuthorizationActor {
  return {
    principalId: ACCOUNT_B,
    handle: 'bob',
    role: 'user',
    scopes: ['reports:read', 'reports:write', 'projects:read', 'projects:write', 'tasks:read'],
    authenticated: true,
    ...overrides,
  };
}

function makeReportRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: REPORT_1,
    visibility: 'shared',
    created_by_principal_id: ACCOUNT_A,
    owner_principal_id: ACCOUNT_A,
    project_id: PROJECT_1,
    project_visibility: 'private',
    project_status: 'active',
    project_owner_principal_id: ACCOUNT_A,
    bound_task_project_id: null,
    task_creator_ids: [],
    task_owner_ids: [],
    task_sponsor_ids: [],
    task_assignee_ids: [],
    task_verifier_ids: [],
    task_audience_principal_ids: [],
    task_audience_group_ids: [],
    task_evidence_reader_ids: [],
    ...overrides,
  };
}

describe('PAK-R1 Reports follow Projects — Unit & Switch Suite', () => {
  const originalEnvAccess = process.env.RELAYHALL_REPORTS_PROJECT_ACCESS;
  const originalEnvFollow = process.env.RELAYHALL_REPORTS_FOLLOW_PROJECTS;

  beforeEach(() => {
    delete process.env.RELAYHALL_REPORTS_PROJECT_ACCESS;
    delete process.env.RELAYHALL_REPORTS_FOLLOW_PROJECTS;
    resetReportsProjectAccessOverrides();
    dispatch.mockReset();
  });

  afterAll(() => {
    if (originalEnvAccess === undefined) delete process.env.RELAYHALL_REPORTS_PROJECT_ACCESS;
    else process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = originalEnvAccess;
    if (originalEnvFollow === undefined) delete process.env.RELAYHALL_REPORTS_FOLLOW_PROJECTS;
    else process.env.RELAYHALL_REPORTS_FOLLOW_PROJECTS = originalEnvFollow;
    resetReportsProjectAccessOverrides();
  });

  describe('Runtime off-switch & per-method overrides (N4)', () => {
    test('defaults to OFF when env is unset, and honours RELAYHALL_REPORTS_PROJECT_ACCESS & RELAYHALL_REPORTS_FOLLOW_PROJECTS', () => {
      expect(isReportsProjectAccessEnabled()).toBe(false);

      process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = 'on';
      expect(isReportsProjectAccessEnabled()).toBe(true);
      process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = 'true';
      expect(isReportsProjectAccessEnabled()).toBe(true);
      process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = '1';
      expect(isReportsProjectAccessEnabled()).toBe(true);
      process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = 'off';
      expect(isReportsProjectAccessEnabled()).toBe(false);
      process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = 'false';
      expect(isReportsProjectAccessEnabled()).toBe(false);

      delete process.env.RELAYHALL_REPORTS_PROJECT_ACCESS;
      process.env.RELAYHALL_REPORTS_FOLLOW_PROJECTS = 'on';
      expect(isReportsProjectAccessEnabled()).toBe(true);
      process.env.RELAYHALL_REPORTS_FOLLOW_PROJECTS = 'off';
      expect(isReportsProjectAccessEnabled()).toBe(false);
    });

    test('supports programmatic global override and per-method overrides independently', () => {
      setReportsProjectAccessEnabled(true);
      expect(isReportsProjectAccessEnabled('authorizeResource')).toBe(true);
      expect(isReportsProjectAccessEnabled('sqlCondition')).toBe(true);
      expect(isReportsProjectAccessEnabled('sqlResource')).toBe(true);
      expect(isReportsProjectAccessEnabled('reportFiling')).toBe(true);

      setReportsProjectAccessMethodOverride('reportFiling', false);
      expect(isReportsProjectAccessEnabled('reportFiling')).toBe(false);
      expect(isReportsProjectAccessEnabled('authorizeResource')).toBe(true);

      setReportsProjectAccessEnabled(false);
      setReportsProjectAccessMethodOverride('sqlCondition', true);
      expect(isReportsProjectAccessEnabled('sqlCondition')).toBe(true);
      expect(isReportsProjectAccessEnabled('authorizeResource')).toBe(false);
    });
  });

  describe('AuthorizationRepository mapResource & sqlResource for report', () => {
    test('exposes null project in OFF mode and full Project coordinates in ON mode', () => {
      const row = makeReportRow({
        project_visibility: 'shared',
        project_status: 'active',
        bound_task_project_id: PROJECT_1,
      });

      setReportsProjectAccessEnabled(false);
      const mappedOff = mapResource('report', row);
      expect(mappedOff.projectId).toBeUndefined();
      expect(mappedOff.project).toBeUndefined();
      expect(mappedOff.inheritedVisibility).toBeUndefined();
      expect(authorizationRepository.sqlResource('report').resource.project).toBeUndefined();

      setReportsProjectAccessEnabled(true);
      const mappedOn = mapResource('report', row);
      expect(mappedOn.projectId).toBe(PROJECT_1);
      expect(mappedOn.project).toBe(PROJECT_1);
      expect(mappedOn.inheritedProjectId).toBe(PROJECT_1);
      expect(mappedOn.inheritedVisibility).toBe('shared');
      expect(mappedOn.projectVisibility).toBe('shared');
      expect(mappedOn.projectStewardId).toBe(ACCOUNT_A);
      expect(mappedOn.boundTaskProjectId).toBe(PROJECT_1);
      expect(authorizationRepository.sqlResource('report').resource.project).toBe('r.project_id');
    });

    test('archived Project preserves inheritedVisibility on mapResource("report") per §3.2:292 while orphaned project_status=null confers null', () => {
      setReportsProjectAccessEnabled(true);
      const mappedArchived = mapResource(
        'report',
        makeReportRow({ project_visibility: 'shared', project_status: 'archived' }),
      );
      expect(mappedArchived.projectId).toBe(PROJECT_1);
      expect(mappedArchived.inheritedVisibility).toBe('shared');
      expect(mappedArchived.projectVisibility).toBe('shared');

      const mappedOrphaned = mapResource(
        'report',
        makeReportRow({ project_visibility: 'shared', project_status: null }),
      );
      expect(mappedOrphaned.inheritedVisibility).toBeNull();
      expect(mappedOrphaned.projectVisibility).toBeNull();
    });
  });

  describe('AuthorizationService.authorizeResource — §3.2 Rules 1–7', () => {
    const authz = new AuthorizationService();

    test('OFF mode: shared Report in a private Project is readable by any Account with reports:read', () => {
      setReportsProjectAccessEnabled(false);
      const report = mapResource('report', makeReportRow());
      const decision = authz.authorizeResource(makeActor(), 'read', report, []);
      expect(decision.allowed).toBe(true);
      expect(decision.basis).toBe('visibility');
    });

    test('ON mode Rule 5: shared Report in a private Project is refused (NO_AUTHORITY) to a non-member Account', () => {
      setReportsProjectAccessEnabled(true);
      const report = mapResource('report', makeReportRow());
      const decision = authz.authorizeResource(makeActor(), 'read', report, []);
      expect(decision.allowed).toBe(false);
      expect(decision.denial).toBe('NO_AUTHORITY');
    });

    test('ON mode Rule 1: non-delegated Administrator reads any Report regardless of Project', () => {
      setReportsProjectAccessEnabled(true);
      const report = mapResource('report', makeReportRow({ visibility: 'private' }));
      const admin = makeActor({ role: 'admin', scopes: ['reports:read'] });
      const decision = authz.authorizeResource(admin, 'read', report, []);
      expect(decision.allowed).toBe(true);
      expect(decision.basis).toBe('administrator');
    });

    test('ON mode Rule 2 & 7: Report author or Account owner reads even without Project read, and Group owner is decided in SQL', () => {
      setReportsProjectAccessEnabled(true);
      const report = mapResource(
        'report',
        makeReportRow({
          author_principal_id: ACCOUNT_B,
          account_owner_principal_id: `group:${GROUP_1}`,
          project_owner_principal_id: ACCOUNT_A,
        }),
      );
      // Author
      expect(authz.authorizeResource(makeActor({ principalId: ACCOUNT_B }), 'read', report, []).allowed).toBe(true);
      // Account owner
      const reportAcctOwner = mapResource(
        'report',
        makeReportRow({
          author_principal_id: ACCOUNT_A,
          account_owner_principal_id: ACCOUNT_B,
          project_owner_principal_id: ACCOUNT_A,
        }),
      );
      expect(authz.authorizeResource(makeActor({ principalId: ACCOUNT_B }), 'read', reportAcctOwner, []).allowed).toBe(
        true,
      );
    });

    test('ON mode Rule 3: Task role holder (assignee/verifier/audience/evidenceReader) reads linked Report without Project read', () => {
      setReportsProjectAccessEnabled(true);
      const report = mapResource(
        'report',
        makeReportRow({
          task_evidence_reader_ids: [ACCOUNT_B],
        }),
      );
      const decision = authz.authorizeResource(makeActor({ principalId: ACCOUNT_B }), 'read', report, []);
      expect(decision.allowed).toBe(true);
      expect(decision.basis).toBe('initiator');
    });

    test('ON mode Rule 4 (N5): unexpired direct or wildcard report grant reads regardless of Project', () => {
      setReportsProjectAccessEnabled(true);
      const report = mapResource('report', makeReportRow());
      const wildcardGrants: AuthorizationGrant[] = [
        { resourceType: 'report', resourceId: null, verb: 'read', expiresAt: null },
      ];
      const decision = authz.authorizeResource(makeActor(), 'read', report, wildcardGrants);
      expect(decision.allowed).toBe(true);
      expect(decision.basis).toBe('wildcard-grant');
    });

    // Amendment E1006: the in-memory Project arm carries the restricted-link
    // guard, so it decides only a Report whose linked Tasks it is handed
    // (`linkedTasks`; these Reports link none). Untold, it admits nothing and
    // the SQL predicate decides.
    const linkingNothing = (row: Record<string, unknown>) => ({ ...mapResource('report', row), linkedTasks: [] });

    test('ON mode Rule 5: Project steward, Project grant holder, or active shared Project reader reads shared Report in Project', () => {
      setReportsProjectAccessEnabled(true);
      // 1. Project steward
      const report1 = linkingNothing(makeReportRow({ project_owner_principal_id: ACCOUNT_B }));
      expect(authz.authorizeResource(makeActor({ principalId: ACCOUNT_B }), 'read', report1, []).allowed).toBe(true);

      // 3. Project grant holder
      const reportGrant = linkingNothing(makeReportRow());
      const projectGrants: AuthorizationGrant[] = [
        { resourceType: 'project', resourceId: PROJECT_1, verb: 'read', expiresAt: null },
      ];
      expect(authz.authorizeResource(makeActor(), 'read', reportGrant, projectGrants).allowed).toBe(true);

      // 4. Active shared Project
      const reportSharedProj = linkingNothing(makeReportRow({ project_visibility: 'shared', project_status: 'active' }));
      expect(authz.authorizeResource(makeActor(), 'read', reportSharedProj, []).allowed).toBe(true);

      // 5. Archived shared Project still admits Project readers per §3.2:292 (active or archived)
      const reportArchivedProj = linkingNothing(makeReportRow({ project_visibility: 'shared', project_status: 'archived' }));
      expect(authz.authorizeResource(makeActor(), 'read', reportArchivedProj, []).allowed).toBe(true);

      // Untold links: the in-memory arm admits nothing and defers to SQL.
      const untold = mapResource('report', makeReportRow({ project_owner_principal_id: ACCOUNT_B }));
      expect(authz.authorizeResource(makeActor({ principalId: ACCOUNT_B }), 'read', untold, []).allowed).toBe(false);
    });

    test('Amendment E1006 (§3.2 rule 6): a private Report in a Project is read by the Project\'s readers, never past a restricted link, and never by a non-reader', () => {
      setReportsProjectAccessEnabled(true);
      const privateInSharedProj = linkingNothing(makeReportRow({
        visibility: 'private',
        project_visibility: 'shared',
        project_status: 'active',
      }));
      expect(authz.authorizeResource(makeActor(), 'read', privateInSharedProj, []).allowed).toBe(true);
      const privateInPrivateProj = linkingNothing(makeReportRow({ visibility: 'private', project_owner_principal_id: ACCOUNT_B }));
      const steward = authz.authorizeResource(makeActor({ principalId: ACCOUNT_B }), 'read', privateInPrivateProj, []);
      expect(steward.allowed).toBe(true);
      // A non-reader of the private Project (neither author nor steward) is refused.
      const nonReader = makeActor({ principalId: '77777777-7777-4777-8777-777777777777' });
      expect(authz.authorizeResource(nonReader, 'read', privateInPrivateProj, []).allowed).toBe(false);
      // A restricted linked Task the reader cannot read keeps the Report hidden.
      const restrictedTask = { type: 'task' as const, id: '00000000-0000-4000-8000-0000000000f1', restrictedAccess: true };
      const linkedRestricted = { ...privateInSharedProj, linkedTasks: [restrictedTask] };
      const decision = authz.authorizeResource(makeActor(), 'read', linkedRestricted, []);
      expect(decision.allowed).toBe(false);
      expect(decision.denial).toBe('NO_AUTHORITY');
      // ...and opens to a reader who reads that Task (here by an exact Task grant).
      expect(authz.authorizeResource(makeActor(), 'read', linkedRestricted, [
        { resourceType: 'task', resourceId: restrictedTask.id, verb: 'read', expiresAt: null },
      ]).allowed).toBe(true);
      // A private Report with NO Project stays closed (rule 5 keeps the label).
      const privateNoProject = linkingNothing(makeReportRow({ visibility: 'private', project_id: null }));
      expect(authz.authorizeResource(makeActor(), 'read', privateNoProject, []).allowed).toBe(false);
    });

    test('ON mode Rule 6: Agent boundTaskProjectId match requires Account owner Project access, while Connectors defer to SQL chain intersection', () => {
      setReportsProjectAccessEnabled(true);
      // Row 2086774: the twin reads the Report's linked Tasks; this Report links none.
      const report = {
        ...mapResource(
          'report',
          makeReportRow({
            project_owner_principal_id: ACCOUNT_A,
            bound_task_project_id: PROJECT_1,
          }),
        ),
        linkedTasks: [],
      };

      const connectorLinksA: DelegationActorLink[] = [
        {
          principalId: CONNECTOR_A,
          kind: 'connector',
          role: 'user',
          parentPrincipalId: ACCOUNT_A,
          boundTaskId: null,
          legacyIdentity: false,
          ownExpression: { scopes: 'parent', objects: 'parent' },
        },
        {
          principalId: ACCOUNT_A,
          kind: 'account',
          role: 'user',
          parentPrincipalId: null,
          boundTaskId: null,
          legacyIdentity: false,
          ownExpression: null,
        },
      ];
      // Connector without role arm defers to SQL chain intersection in authorizeResource
      const connectorA = makeActor({
        principalId: CONNECTOR_A,
        delegation: { links: connectorLinksA },
      });
      expect(authz.authorizeResource(connectorA, 'read', report, []).allowed).toBe(false);
      const connectorCond = authz.sqlCondition(
        connectorA,
        'read',
        authorizationRepository.sqlResource('report').resource,
        1,
      );
      expect(connectorCond.sql).toContain('FROM projects rpt_proj WHERE rpt_proj.id = r.project_id');

      const connectorLinksB: DelegationActorLink[] = [
        {
          principalId: CONNECTOR_A,
          kind: 'connector',
          role: 'user',
          parentPrincipalId: ACCOUNT_B,
          boundTaskId: null,
          legacyIdentity: false,
          ownExpression: { scopes: 'parent', objects: 'parent' },
        },
        {
          principalId: ACCOUNT_B,
          kind: 'account',
          role: 'user',
          parentPrincipalId: null,
          boundTaskId: null,
          legacyIdentity: false,
          ownExpression: null,
        },
      ];

      // Agent bound to TASK_1 in PROJECT_1 whose Account owner (ACCOUNT_A) can read PROJECT_1 -> allowed
      const agentLinksA: DelegationActorLink[] = [
        {
          principalId: AGENT_A,
          kind: 'agent',
          role: 'agent',
          parentPrincipalId: CONNECTOR_A,
          boundTaskId: TASK_1,
          boundTaskRole: 'implementer',
          legacyIdentity: false,
          ownExpression: { scopes: 'parent', objects: 'parent' },
        },
        ...connectorLinksA,
      ];
      const agentA = makeActor({
        principalId: AGENT_A,
        role: 'agent',
        delegation: { links: agentLinksA },
      });
      expect(authz.authorizeResource(agentA, 'read', report, []).allowed).toBe(true);
      expect(authz.authorizeResource(agentA, 'read', report, []).basis).toBe('bound-task-context');

      // Agent bound to TASK_1 in PROJECT_1 whose Account owner (ACCOUNT_B) CANNOT read PROJECT_1 -> denied
      const agentLinksB: DelegationActorLink[] = [
        {
          principalId: AGENT_A,
          kind: 'agent',
          role: 'agent',
          parentPrincipalId: CONNECTOR_A,
          boundTaskId: TASK_1,
          boundTaskRole: 'implementer',
          legacyIdentity: false,
          ownExpression: { scopes: 'parent', objects: 'parent' },
        },
        ...connectorLinksB,
      ];
      const agentB = makeActor({
        principalId: AGENT_A,
        role: 'agent',
        delegation: { links: agentLinksB },
      });
      expect(authz.authorizeResource(agentB, 'read', report, []).allowed).toBe(false);
    });

    test('Row 2086774: the in-memory bound-task-context Report arm applies the parent Account restricted-link guard', () => {
      setReportsProjectAccessEnabled(true);
      const report = mapResource(
        'report',
        makeReportRow({
          project_owner_principal_id: ACCOUNT_A,
          bound_task_project_id: PROJECT_1,
        }),
      );
      const agent = makeActor({
        principalId: AGENT_A,
        role: 'agent',
        delegation: {
          links: [
            {
              principalId: AGENT_A,
              kind: 'agent',
              role: 'agent',
              parentPrincipalId: CONNECTOR_A,
              boundTaskId: TASK_1,
              boundTaskRole: 'implementer',
              legacyIdentity: false,
              ownExpression: { scopes: 'parent', objects: 'parent' },
            },
            {
              principalId: CONNECTOR_A,
              kind: 'connector',
              role: 'user',
              parentPrincipalId: ACCOUNT_A,
              boundTaskId: null,
              legacyIdentity: false,
              ownExpression: { scopes: 'parent', objects: 'parent' },
            },
            {
              principalId: ACCOUNT_A,
              kind: 'account',
              role: 'user',
              parentPrincipalId: null,
              boundTaskId: null,
              legacyIdentity: false,
              ownExpression: null,
            },
          ],
        },
      });
      const OPEN_TASK = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const RESTRICTED_TASK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const task = (id: string, restrictedAccess: boolean, accountOwnerPrincipalId: string = ACCOUNT_B) => ({
        type: 'task' as const,
        id,
        restrictedAccess,
        accountOwnerPrincipalId,
        inheritedProjectId: PROJECT_1,
        visibility: 'private' as const,
      });
      const decide = (linkedTasks?: Array<ReturnType<typeof task>>, grants: AuthorizationGrant[] = []) =>
        authz.authorizeResource(agent, 'read', linkedTasks === undefined ? report : { ...report, linkedTasks }, grants).allowed;
      // Not told the links: the twin admits nothing (the SQL arm decides).
      expect(decide()).toBe(false);
      expect(decide([])).toBe(true);
      expect(decide([task(OPEN_TASK, false)])).toBe(true);
      // A restricted (Task or Phase) link the parent Account cannot read conceals the Report,
      // whichever other links it carries.
      expect(decide([task(RESTRICTED_TASK, true)])).toBe(false);
      expect(decide([task(OPEN_TASK, false), task(RESTRICTED_TASK, true)])).toBe(false);
      // The guard is the PARENT's: once the Account reads the restricted Task, the Report shows.
      expect(decide([task(RESTRICTED_TASK, true, ACCOUNT_A)])).toBe(true);
      expect(decide([task(RESTRICTED_TASK, true)], [{ resourceType: 'task', resourceId: RESTRICTED_TASK, verb: 'read' }])).toBe(true);
      // A Project Grant never lends a restricted Task, so it does not lift the guard.
      expect(decide([task(RESTRICTED_TASK, true)], [{ resourceType: 'project', resourceId: PROJECT_1, verb: 'read' }])).toBe(false);
    });
  });

  describe('AuthorizationService.sqlCondition — Q21 ★A & SQL predicate', () => {
    const authz = new AuthorizationService();

    test('Q21 ★A: reports_reader SQL condition carries no project_id IS NULL cap when OFF and enforces (r.project_id IS NULL) when ON', () => {
      const readerActor = makeActor({
        principalId: REPORTS_READER_ID,
        handle: 'reports_reader',
        scopes: ['reports:read'],
      });

      setReportsProjectAccessEnabled(false);
      const condOff = authz.sqlCondition(readerActor, 'read', authorizationRepository.sqlResource('report').resource, 1);
      expect(condOff.sql).not.toContain('r.project_id IS NULL');

      setReportsProjectAccessEnabled(true);
      const condOn = authz.sqlCondition(readerActor, 'read', authorizationRepository.sqlResource('report').resource, 1);
      expect(condOn.sql).toMatch(/AND r\.project_id IS NULL\)$/);
      expect(condOn.sql).not.toContain('FROM projects rpt_proj');
    });

    test('ON mode SQL condition for an Account splits (r.project_id IS NULL) and (r.project_id IS NOT NULL)', () => {
      setReportsProjectAccessEnabled(true);
      const actor = makeActor({ principalId: ACCOUNT_B });
      const cond = authz.sqlCondition(actor, 'read', authorizationRepository.sqlResource('report').resource, 1);
      expect(cond.sql).toContain('r.project_id IS NULL');
      expect(cond.sql).toContain('r.project_id IS NOT NULL');
      expect(cond.sql).toContain('FROM projects rpt_proj WHERE rpt_proj.id = r.project_id');
      expect(cond.params).toContain(ACCOUNT_B);
    });

    test('BLOCKER-2: Connector own(project) caps report:all-of-type on Project-attached Reports and admits Rule-6 Project Reports without a report own() selector', () => {
      setReportsProjectAccessEnabled(true);
      const reportShape = authorizationRepository.sqlResource('report').resource;

      // Case 1: Connector with project: exact [PROJECT_1] + report: all-of-type
      const connNarrowedWithWildcardReport = makeActor({
        principalId: CONNECTOR_A,
        handle: 'conn-narrow-p1',
        role: 'service',
        delegation: {
          links: [
            {
              principalId: CONNECTOR_A,
              kind: 'service',
              role: 'service',
              parentPrincipalId: ACCOUNT_A,
              boundTaskId: null,
              boundTaskRole: null,
              legacyIdentity: false,
              ownExpression: {
                scopes: 'parent',
                objects: [
                  { resourceType: 'project', selectorForm: 'exact', selectorIds: [PROJECT_1], verbs: ['read'] },
                  { resourceType: 'report', selectorForm: 'all-of-type', selectorIds: [], verbs: ['read'] },
                ],
              },
            },
            {
              principalId: ACCOUNT_A,
              kind: 'human',
              role: 'admin',
              parentPrincipalId: null,
              boundTaskId: null,
              boundTaskRole: null,
              legacyIdentity: false,
              ownExpression: null,
            },
          ],
        },
      });
      const cond1 = authz.sqlCondition(connNarrowedWithWildcardReport, 'read', reportShape, 1);
      expect(cond1.sql).toContain('(r.project_id IS NULL OR (r.project_id = ANY(');
      expect(cond1.params).toContainEqual([PROJECT_1]);

      // Case 2: Connector with project: exact [PROJECT_1] and NO report rule in own.objects
      const connProjectOnly = makeActor({
        principalId: CONNECTOR_A,
        handle: 'conn-p1-only',
        role: 'service',
        delegation: {
          links: [
            {
              principalId: CONNECTOR_A,
              kind: 'service',
              role: 'service',
              parentPrincipalId: ACCOUNT_A,
              boundTaskId: null,
              boundTaskRole: null,
              legacyIdentity: false,
              ownExpression: {
                scopes: 'parent',
                objects: [
                  { resourceType: 'project', selectorForm: 'exact', selectorIds: [PROJECT_1], verbs: ['read'] },
                ],
              },
            },
            {
              principalId: ACCOUNT_A,
              kind: 'human',
              role: 'user',
              parentPrincipalId: null,
              boundTaskId: null,
              boundTaskRole: null,
              legacyIdentity: false,
              ownExpression: null,
            },
          ],
        },
      });
      const cond2 = authz.sqlCondition(connProjectOnly, 'read', reportShape, 1);
      expect(cond2.sql).not.toBe('FALSE');
      expect(cond2.sql).toContain('r.project_id IS NOT NULL');
      expect(cond2.sql).toContain('r.project_id = ANY(');
      expect(cond2.params).toContainEqual([PROJECT_1]);
    });

    test('§3.2: sqlResource and sqlCondition accept per-call reportsProjectAccess option without mutating global overrides', () => {
      setReportsProjectAccessEnabled(false);
      const actor = makeActor({ principalId: ACCOUNT_B, handle: 'bob', role: 'user' });
      const shapeOff = authorizationRepository.sqlResource('report', { reportsProjectAccess: false }).resource;
      const shapeOn = authorizationRepository.sqlResource('report', { reportsProjectAccess: true }).resource;
      expect(shapeOff.project).toBeUndefined();
      expect(shapeOn.project).toBe('r.project_id');

      const condOff = authz.sqlCondition(actor, 'read', shapeOff, 1, { reportsProjectAccess: false });
      const condOn = authz.sqlCondition(actor, 'read', shapeOn, 1, { reportsProjectAccess: true });
      expect(condOff.sql).not.toContain('rpt_proj');
      expect(condOn.sql).toContain('rpt_proj');
      // Global flag remains false
      expect(isReportsProjectAccessEnabled()).toBe(false);
    });
  });

  describe('MCP tool relayhall_reports_access_dry_run (4-plane parity)', () => {
    test('dispatches ONE GET to /reports/access-dry-run and formats concise + detailed output', async () => {
      const tool = MCP_TOOLS.find((t) => t.name === 'relayhall_reports_access_dry_run');
      expect(tool).toBeDefined();

      const body = {
        success: true,
        flagEnabled: false,
        generatedAt: '2026-11-15T12:00:00.000Z',
        summary: {
          totalActiveReports: 5,
          attachedProjectReportsCount: 2,
          unattachedReportsCount: 3,
          projectsWithReportsCount: 1,
          reportsReaderRetainedCount: 3,
          reportsReaderGatedByProjectCount: 2,
          wildcardReportGrantsCount: 1,
          reportAccessProfilesCount: 0,
        },
        reportsReaderImpact: {
          retainedUnprojectedCount: 3,
          excludedProjectedCount: 2,
          excludedReportIds: [REPORT_1],
          rule: 'Q21 ★A: reports_reader reads unprojected Reports (project_id IS NULL) only.',
        },
        perProjectImpact: [],
        perReportImpact: [],
        accountImpact: [],
        connectorImpact: [],
        wildcardAndProfileHolders: {
          wildcardReportGrants: [
            {
              grantId: 'g1',
              granteeType: 'principal',
              granteeId: CONNECTOR_A,
              granteeHandle: 'archive-sync-connector',
              granteeDisplayName: 'Archive Sync Connector',
              granteeKind: 'connector',
              granteeGroupName: null,
              verb: 'read',
              expiresAt: null,
              effect: 'Rule 4: grants read on every Report regardless of Project',
            },
          ],
          reportAccessProfiles: [],
        },
        attachedProjectReports: [],
      };

      dispatch.mockResolvedValueOnce({ status: 200, body, headers: {} } as never);
      const concise = await tool!.handler(
        {},
        { authorization: 'Bearer rh_dev_admin.secretsecretsecret', toolName: 'relayhall_reports_access_dry_run' },
      );
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls[0][0]).toEqual({
        method: 'GET',
        path: '/reports/access-dry-run',
        query: undefined,
        body: undefined,
        headers: undefined,
        authorization: 'Bearer rh_dev_admin.secretsecretsecret',
      });
      expect(concise).toContain('RELAYHALL_REPORTS_PROJECT_ACCESS=off');
      expect(concise).toContain('archive-sync-connector');

      dispatch.mockResolvedValueOnce({ status: 200, body, headers: {} } as never);
      const detailed = await tool!.handler(
        { response_format: 'detailed' },
        { authorization: 'Bearer rh_dev_admin.secretsecretsecret', toolName: 'relayhall_reports_access_dry_run' },
      );
      expect(JSON.parse(detailed)).toEqual(body);
    });
  });
});
