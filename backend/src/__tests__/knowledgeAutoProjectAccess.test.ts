/**
 * CORE-ACCESS-P6: Automatic Project Knowledge Access for Administrators and
 * Project Owners (human & Group stewards), plus E937 archived project read-only
 * compartment retention in KnowledgeLifecycleExporter and KnowledgeSourceAccess.
 */
jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));

import {
  createLifecyclePayload,
  lifecycleImportReadBack,
  prepareLifecycleGeneration,
  recordLifecycleSelection,
  validateLifecycleConfig,
  type LifecycleExportConfig,
  type LifecycleRows,
} from '../services/KnowledgeLifecycleExporter';
import {
  deliveryOf,
  readSourceAccess,
  type AccessSource,
} from '../services/KnowledgeSourceAccess';
import { knowledgeSharedWriterService } from '../services/KnowledgeSharedWriterService';

const SOURCE_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '22222222-2222-4222-8222-222222222221';
const OPERATOR_ID = '22222222-2222-4222-8222-222222222222';
const ORCHESTRATOR_ID = '22222222-2222-4222-8222-222222222223';
const OWNER_HUMAN_ID = '33333333-3333-4333-8333-333333333331';
const STEWARD_OWNER_ID = '44444444-4444-4444-8444-444444444441';
const STEWARD_MANAGER_ID = '44444444-4444-4444-8444-444444444442';
const PLAIN_USER_ID = '55555555-5555-4555-8555-555555555551';
const DISABLED_ADMIN_ID = '66666666-6666-4666-8666-666666666661';
const PARENTED_ADMIN_ID = '66666666-6666-4666-8666-666666666662';
const SERVICE_ADMIN_ID = '66666666-6666-4666-8666-666666666663';
const UNEXPORTED_ADMIN_ID = '66666666-6666-4666-8666-666666666664';

const GROUP_OWNER_ID = '77777777-7777-4777-8777-777777777771';
const GROUP_RELEVANT_ID = '77777777-7777-4777-8777-777777777772';

const PROJECT_ACTIVE_HUMAN = '88888888-8888-4888-8888-888888888881';
const PROJECT_ACTIVE_GROUP = '88888888-8888-4888-8888-888888888882';
const PROJECT_ARCHIVED = '88888888-8888-4888-8888-888888888883';
const APPROVAL_ID = '99999999-9999-4999-8999-999999999991';

function baseConfig(overrides: Partial<LifecycleExportConfig> = {}): LifecycleExportConfig {
  return validateLifecycleConfig({
    enabled: true,
    sourceId: SOURCE_ID,
    sourceConfigVersion: 'v1',
    expectedServiceRevision: SOURCE_ID,
    issuer: 'relayhall-core',
    actorRef: 'deployment-owner',
    accountSelection: 'all-human',
    projectSelection: 'all-projects',
    accountIds: [],
    projectIds: [],
    projectGrants: [],
    personalConsents: [],
    keyRef: 'file:/etc/relayhall/key',
    kid: 'lifecycle-1',
    outputPath: '/var/lib/relayhall/snapshot',
    generationPath: '/var/lib/relayhall/generation',
    ...overrides,
  });
}

function baseRows(overrides: Partial<LifecycleRows> = {}): LifecycleRows {
  return {
    source: {
      id: SOURCE_ID,
      slug: 'brain',
      status: 'published',
      retired_at: null,
      revision: SOURCE_ID,
      knowledge_query_endpoint: 'https://source.invalid/knowledge/search',
      knowledge_claims_mode: 'asserted',
      knowledge_subject_mode: 'direct',
      knowledge_relevant_groups: [GROUP_RELEVANT_ID],
      descriptor: {
        knowledgeSource: {
          protocol_version: 2,
          compartment_mode: 'dynamic-opaque',
          contentKinds: ['docs'],
          categories: ['brain:note'],
          compartments: [],
        },
      },
    },
    accounts: [
      { id: ADMIN_ID, display_name: 'Admin One', handle: 'admin1', status: 'active', kind: 'human', role: 'admin', parent_principal_id: null },
      { id: OPERATOR_ID, display_name: 'Operator One', handle: 'op1', status: 'active', kind: 'human', role: 'operator', parent_principal_id: null },
      { id: ORCHESTRATOR_ID, display_name: 'Orch One', handle: 'orch1', status: 'active', kind: 'human', role: 'orchestrator', parent_principal_id: null },
      { id: OWNER_HUMAN_ID, display_name: 'Human Owner', handle: 'owner1', status: 'active', kind: 'human', role: 'user', parent_principal_id: null },
      { id: STEWARD_OWNER_ID, display_name: 'Group Owner Steward', handle: 'steward1', status: 'active', kind: 'human', role: null, parent_principal_id: null },
      { id: STEWARD_MANAGER_ID, display_name: 'Group Manager Steward', handle: 'steward2', status: 'active', kind: 'human', role: 'user', parent_principal_id: null },
      { id: PLAIN_USER_ID, display_name: 'Plain User', handle: 'plain1', status: 'active', kind: 'human', role: 'user', parent_principal_id: null },
      { id: DISABLED_ADMIN_ID, display_name: 'Disabled Admin', handle: 'dadmin', status: 'disabled', kind: 'human', role: 'admin', parent_principal_id: null },
      { id: PARENTED_ADMIN_ID, display_name: 'Parented Admin', handle: 'padmin', status: 'active', kind: 'human', role: 'admin', parent_principal_id: ADMIN_ID },
      { id: SERVICE_ADMIN_ID, display_name: 'Service Admin', handle: 'sadmin', status: 'active', kind: 'service', role: 'admin', parent_principal_id: null },
    ],
    projects: [
      { id: PROJECT_ACTIVE_HUMAN, name: 'Human Owned Project', status: 'active', owner_principal_id: OWNER_HUMAN_ID },
      { id: PROJECT_ACTIVE_GROUP, name: 'Group Owned Project', status: 'active', owner_principal_id: GROUP_OWNER_ID },
      { id: PROJECT_ARCHIVED, name: 'Archived Project', status: 'archived', owner_principal_id: OWNER_HUMAN_ID },
    ],
    groups: [{ id: GROUP_RELEVANT_ID }],
    projectGroupStewards: [
      { group_id: GROUP_OWNER_ID, account_id: STEWARD_OWNER_ID },
      { group_id: GROUP_OWNER_ID, account_id: STEWARD_MANAGER_ID },
    ],
    ...overrides,
  };
}

describe('CORE-ACCESS-P6 — KnowledgeLifecycleExporter automatic project access & E937 archived project retention', () => {
  test('emits implicit read+write grants for active parentless human Administrators (admin, operator, orchestrator) and human/Group-steward Project Owners', () => {
    const payload = createLifecyclePayload(baseConfig(), baseRows(), 1, 1000);
    const byProject = Object.fromEntries(payload.projects.map((p) => [p.id, p]));

    expect(byProject[PROJECT_ACTIVE_HUMAN].active).toBe(true);
    expect(byProject[PROJECT_ACTIVE_HUMAN].grants).toEqual([
      { subject_type: 'user', subject_id: ADMIN_ID, operation: 'read', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: ADMIN_ID, operation: 'write', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: OPERATOR_ID, operation: 'read', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: OPERATOR_ID, operation: 'write', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: ORCHESTRATOR_ID, operation: 'read', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: ORCHESTRATOR_ID, operation: 'write', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: OWNER_HUMAN_ID, operation: 'read', consent_ref: 'system:project-owner' },
      { subject_type: 'user', subject_id: OWNER_HUMAN_ID, operation: 'write', consent_ref: 'system:project-owner' },
    ]);

    expect(byProject[PROJECT_ACTIVE_GROUP].active).toBe(true);
    expect(byProject[PROJECT_ACTIVE_GROUP].grants).toEqual([
      { subject_type: 'user', subject_id: ADMIN_ID, operation: 'read', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: ADMIN_ID, operation: 'write', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: OPERATOR_ID, operation: 'read', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: OPERATOR_ID, operation: 'write', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: ORCHESTRATOR_ID, operation: 'read', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: ORCHESTRATOR_ID, operation: 'write', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: STEWARD_OWNER_ID, operation: 'read', consent_ref: 'system:project-group-owner' },
      { subject_type: 'user', subject_id: STEWARD_OWNER_ID, operation: 'write', consent_ref: 'system:project-group-owner' },
      { subject_type: 'user', subject_id: STEWARD_MANAGER_ID, operation: 'read', consent_ref: 'system:project-group-owner' },
      { subject_type: 'user', subject_id: STEWARD_MANAGER_ID, operation: 'write', consent_ref: 'system:project-group-owner' },
    ]);

    // Disabled, parented, service, and plain user accounts never receive implicit administrator grants.
    const grantedUsers = new Set(payload.projects.flatMap((p) => p.grants.map((g) => g.subject_id)));
    expect(grantedUsers.has(DISABLED_ADMIN_ID)).toBe(false);
    expect(grantedUsers.has(PARENTED_ADMIN_ID)).toBe(false);
    expect(grantedUsers.has(SERVICE_ADMIN_ID)).toBe(false);
    expect(grantedUsers.has(PLAIN_USER_ID)).toBe(false);

    // Even if a parented human row is passed as owner_principal_id or in projectGroupStewards, it never receives implicit project-owner or project-group-owner grants.
    const parentedOwnerPayload = createLifecyclePayload(
      baseConfig(),
      baseRows({
        projects: [
          { id: PROJECT_ACTIVE_HUMAN, name: 'Parented Owner Project', status: 'active', owner_principal_id: PARENTED_ADMIN_ID },
          { id: PROJECT_ACTIVE_GROUP, name: 'Parented Steward Project', status: 'active', owner_principal_id: GROUP_OWNER_ID },
        ],
        projectGroupStewards: [
          { group_id: GROUP_OWNER_ID, account_id: PARENTED_ADMIN_ID },
          { group_id: GROUP_OWNER_ID, account_id: STEWARD_OWNER_ID },
        ],
      }),
      2,
      1015,
    );
    const parentedGrantedUsers = new Set(parentedOwnerPayload.projects.flatMap((p) => p.grants.map((g) => g.subject_id)));
    expect(parentedGrantedUsers.has(PARENTED_ADMIN_ID)).toBe(false);
  });

  test('E937 archived project rule: emits active: true on archived project compartments and filters grants to read ONLY', () => {
    const rows = baseRows({
      compartmentGrants: [
        { project_id: PROJECT_ARCHIVED, subject_type: 'user', subject_id: PLAIN_USER_ID, operation: 'read', consent_ref: 'explicit-read', approval_id: null },
        { project_id: PROJECT_ARCHIVED, subject_type: 'user', subject_id: PLAIN_USER_ID, operation: 'write', consent_ref: 'explicit-write', approval_id: null },
        { project_id: PROJECT_ARCHIVED, subject_type: 'group', subject_id: GROUP_RELEVANT_ID, operation: 'read', consent_ref: 'group-read', approval_id: null },
        { project_id: PROJECT_ARCHIVED, subject_type: 'group', subject_id: GROUP_RELEVANT_ID, operation: 'write', consent_ref: 'group-write', approval_id: null },
      ],
    });
    const payload = createLifecyclePayload(baseConfig(), rows, 1, 1000);
    const archived = payload.projects.find((p) => p.id === PROJECT_ARCHIVED)!;
    expect(archived.active).toBe(true);
    expect(archived.grants).toEqual([
      { subject_type: 'group', subject_id: GROUP_RELEVANT_ID, operation: 'read', consent_ref: 'group-read' },
      { subject_type: 'user', subject_id: ADMIN_ID, operation: 'read', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: OPERATOR_ID, operation: 'read', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: ORCHESTRATOR_ID, operation: 'read', consent_ref: 'system:administrator' },
      { subject_type: 'user', subject_id: OWNER_HUMAN_ID, operation: 'read', consent_ref: 'system:project-owner' },
      { subject_type: 'user', subject_id: PLAIN_USER_ID, operation: 'read', consent_ref: 'explicit-read' },
    ]);
    expect(archived.grants.every((g) => g.operation === 'read')).toBe(true);
  });

  test('deduplicates implicit grants after explicit grants (preserving explicit consent_ref) and leaves personal_consents untouched', () => {
    const rows = baseRows({
      projects: [
        // ADMIN_ID is also the project owner here; explicit read grant exists for ADMIN_ID
        { id: PROJECT_ACTIVE_HUMAN, name: 'Admin Owned Project', status: 'active', owner_principal_id: ADMIN_ID },
      ],
      compartmentGrants: [
        {
          project_id: PROJECT_ACTIVE_HUMAN,
          subject_type: 'user',
          subject_id: ADMIN_ID,
          operation: 'read',
          consent_ref: 'explicit-approval-ref',
          approval_id: APPROVAL_ID,
        },
      ],
      personalConsents: [
        { owner_id: OWNER_HUMAN_ID, reader_id: PLAIN_USER_ID, consent_ref: 'personal-1' },
      ],
    });
    const payload = createLifecyclePayload(baseConfig(), rows, 1, 1000);
    const adminGrants = payload.projects[0].grants.filter((g) => g.subject_id === ADMIN_ID);
    expect(adminGrants).toEqual([
      { subject_type: 'user', subject_id: ADMIN_ID, operation: 'read', consent_ref: 'explicit-approval-ref' },
      { subject_type: 'user', subject_id: ADMIN_ID, operation: 'write', consent_ref: 'system:administrator' },
    ]);
    expect(payload.personal_consents).toEqual([
      { owner_id: OWNER_HUMAN_ID, reader_id: PLAIN_USER_ID, consent_ref: 'personal-1' },
    ]);
  });

  test('prepareLifecycleGeneration passes lifecycleImportReadBack byte-for-byte on first generation and preserves carriedApprovalIds', async () => {
    const cfg = baseConfig({
      accountSelection: 'explicit',
      projectSelection: 'explicit',
      accountIds: [ADMIN_ID, OWNER_HUMAN_ID, STEWARD_OWNER_ID, PLAIN_USER_ID],
      projectIds: [PROJECT_ACTIVE_HUMAN, PROJECT_ACTIVE_GROUP, PROJECT_ARCHIVED],
      projectGrants: [
        {
          projectId: PROJECT_ACTIVE_HUMAN,
          grants: [
            { subject_type: 'user', subject_id: ADMIN_ID, operation: 'read', consent_ref: 'cfg-admin-read' },
            { subject_type: 'user', subject_id: PLAIN_USER_ID, operation: 'read', consent_ref: 'cfg-plain-read' },
          ],
        },
      ],
      personalConsents: [
        { owner_id: OWNER_HUMAN_ID, reader_id: PLAIN_USER_ID, consent_ref: 'cfg-consent' },
      ],
    });
    const r = baseRows({
      accounts: [
        { id: ADMIN_ID, display_name: 'Admin One', handle: 'admin1', status: 'active', kind: 'human', role: 'admin', parent_principal_id: null },
        { id: OWNER_HUMAN_ID, display_name: 'Human Owner', handle: 'owner1', status: 'active', kind: 'human', role: 'user', parent_principal_id: null },
        { id: STEWARD_OWNER_ID, display_name: 'Group Owner Steward', handle: 'steward1', status: 'active', kind: 'human', role: null, parent_principal_id: null },
        { id: PLAIN_USER_ID, display_name: 'Plain User', handle: 'plain1', status: 'active', kind: 'human', role: 'user', parent_principal_id: null },
        { id: UNEXPORTED_ADMIN_ID, display_name: 'Unexported Admin', handle: 'uadmin', status: 'active', kind: 'human', role: 'admin', parent_principal_id: null },
      ],
    });

    const queries: string[] = [];
    const client = {
      query: jest.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes('FROM audit_events')) return { rows: [] }; // not yet imported -> triggers first-generation importReadBack
        if (sql.includes('SELECT 1 FROM projects')) return { rows: [{ '?column?': 1 }] };
        if (sql.includes('FROM services s LEFT JOIN service_descriptor_versions')) return { rows: [r.source] };
        if (sql.includes('FROM principals WHERE')) return { rows: r.accounts.filter((a) => cfg.accountIds.includes(a.id)) };
        if (sql.includes('FROM projects WHERE')) return { rows: r.projects };
        if (sql.includes('FROM groups WHERE')) return { rows: r.groups };
        if (sql.includes('FROM group_members gm') && sql.includes('steward_row')) {
          return { rows: [{ group_id: GROUP_OWNER_ID, account_id: STEWARD_OWNER_ID }] };
        }
        if (sql.includes('FROM knowledge_compartment_grants')) {
          return {
            rows: [
              { project_id: PROJECT_ACTIVE_HUMAN, subject_type: 'user', subject_id: ADMIN_ID, operation: 'read', consent_ref: 'cfg-admin-read', approval_id: APPROVAL_ID },
              { project_id: PROJECT_ACTIVE_HUMAN, subject_type: 'user', subject_id: PLAIN_USER_ID, operation: 'read', consent_ref: 'cfg-plain-read', approval_id: null },
            ],
          };
        }
        if (sql.includes('FROM knowledge_personal_consents')) {
          return {
            rows: [{ owner_id: OWNER_HUMAN_ID, reader_id: PLAIN_USER_ID, consent_ref: 'cfg-consent' }],
          };
        }
        return { rows: [] };
      }),
    };

    const prepared = await prepareLifecycleGeneration(client, cfg, 1, 2000);
    expect(prepared.importReadBack).not.toBeNull();
    expect(prepared.importReadBack?.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(prepared.carriedApprovalIds).toEqual([APPROVAL_ID]);

    // Verify widened SELECT queries executed
    expect(queries.some((q) => q.includes('SELECT id,display_name,handle,status,kind,role,parent_principal_id FROM principals'))).toBe(true);
    expect(queries.some((q) => q.includes('SELECT id,name,status,owner_principal_id FROM projects'))).toBe(true);

    // Verify lifecycleImportReadBack directly
    const fromCfg = createLifecyclePayload(cfg, { ...r, compartmentGrants: undefined, personalConsents: undefined }, 1, 2000);
    expect(lifecycleImportReadBack(fromCfg, prepared.payload).digest).toBe(prepared.importReadBack?.digest);
  });
});

describe('CORE-ACCESS-P6 — KnowledgeSourceAccess implicit project grants & archived project delivery', () => {
  const SOURCE: AccessSource = {
    id: SOURCE_ID,
    slug: 'brain',
    name: 'RelayBrain',
    relevantGroups: [GROUP_RELEVANT_ID],
  };

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(knowledgeSharedWriterService, 'list').mockResolvedValue({ writers: [], youCanWrite: false } as never);
    recordLifecycleSelection(
      baseConfig({
        accountSelection: 'explicit',
        projectSelection: 'explicit',
        accountIds: [ADMIN_ID, OWNER_HUMAN_ID, STEWARD_OWNER_ID, PLAIN_USER_ID],
        projectIds: [PROJECT_ACTIVE_HUMAN, PROJECT_ACTIVE_GROUP, PROJECT_ARCHIVED],
      }),
      new Date('2026-11-17T12:00:00Z'),
    );
  });

  test('deliveryOf marks write on archived project as project-inactive while read checks subject delivery', () => {
    const selection = recordLifecycleSelection(baseConfig());
    const human = { kind: 'human', status: 'active' };
    const relevant = new Set([GROUP_RELEVANT_ID]);

    expect(
      deliveryOf({
        selection,
        project: { id: PROJECT_ARCHIVED, status: 'archived' },
        subject: { type: 'user', id: OWNER_HUMAN_ID },
        operation: 'write',
        account: human,
        groupExists: false,
        relevantGroups: relevant,
      }),
    ).toEqual({ delivered: false, reason: 'project-inactive' });

    expect(
      deliveryOf({
        selection,
        project: { id: PROJECT_ARCHIVED, status: 'archived' },
        subject: { type: 'user', id: OWNER_HUMAN_ID },
        operation: 'read',
        account: human,
        groupExists: false,
        relevantGroups: relevant,
      }),
    ).toEqual({ delivered: true, reason: null });
  });

  test('readSourceAccess synthesizes deduplicated implicit system grants in administrator and owner views', async () => {
    const projects = [
      { id: PROJECT_ACTIVE_HUMAN, name: 'Human Owned', status: 'active', owner_principal_id: OWNER_HUMAN_ID },
      { id: PROJECT_ACTIVE_GROUP, name: 'Group Owned', status: 'active', owner_principal_id: GROUP_OWNER_ID },
      { id: PROJECT_ARCHIVED, name: 'Archived Owned', status: 'archived', owner_principal_id: OWNER_HUMAN_ID },
    ];
    const principals = [
      { id: ADMIN_ID, handle: 'admin1', display_name: 'Admin One', kind: 'human', status: 'active', role: 'admin', parent_principal_id: null },
      { id: UNEXPORTED_ADMIN_ID, handle: 'uadmin', display_name: 'Unexported Admin', kind: 'human', status: 'active', role: 'operator', parent_principal_id: null },
      { id: OWNER_HUMAN_ID, handle: 'owner1', display_name: 'Human Owner', kind: 'human', status: 'active', role: 'user', parent_principal_id: null },
      { id: STEWARD_OWNER_ID, handle: 'steward1', display_name: 'Group Steward', kind: 'human', status: 'active', role: 'user', parent_principal_id: null },
      { id: PLAIN_USER_ID, handle: 'plain1', display_name: 'Plain Reader', kind: 'human', status: 'active', role: 'user', parent_principal_id: null },
    ];
    const explicitGrants = [
      // Explicit read grant for ADMIN_ID on PROJECT_ACTIVE_HUMAN (should not be duplicated by implicit grant)
      {
        project_id: PROJECT_ACTIVE_HUMAN,
        subject_type: 'user',
        subject_id: ADMIN_ID,
        operation: 'read',
        approval_id: APPROVAL_ID,
        added_by: OWNER_HUMAN_ID,
        added_at: new Date('2026-11-01T10:00:00Z'),
        expires_at: null,
      },
      // Explicit write grant on PROJECT_ARCHIVED (should report delivered: false, notDeliveredReason: 'project-inactive')
      {
        project_id: PROJECT_ARCHIVED,
        subject_type: 'user',
        subject_id: PLAIN_USER_ID,
        operation: 'write',
        approval_id: null,
        added_by: 'system',
        added_at: new Date('2026-11-01T10:00:00Z'),
        expires_at: null,
      },
    ];

    const queryable = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        if (/FROM knowledge_compartment_grants/.test(sql)) {
          return {
            rows: params.length > 2
              ? explicitGrants.filter((g) => (params[2] as string[]).includes(g.project_id))
              : explicitGrants,
          };
        }
        if (/FROM projects/.test(sql)) {
          return {
            rows: params.length > 1
              ? projects.filter((p) => (params[0] as string[]).includes(p.id))
              : projects,
          };
        }
        if (/FROM group_members gm/.test(sql)) {
          return { rows: [{ group_id: GROUP_OWNER_ID, account_id: STEWARD_OWNER_ID }] };
        }
        if (/FROM principals/.test(sql)) {
          if (/role = ANY/.test(sql)) {
            return { rows: principals.filter((p) => (params[0] as string[]).includes(p.role)) };
          }
          return { rows: principals.filter((p) => (params[0] as string[]).includes(p.id)) };
        }
        if (/FROM approvals/.test(sql)) {
          return { rows: [{ id: APPROVAL_ID, applied_effect: { sourceId: SOURCE_ID, generation: 3 } }] };
        }
        if (/FROM knowledge_personal_consents/.test(sql)) {
          return { rows: [{ count: 1 }] };
        }
        return { rows: [] };
      }),
    };

    // 1. Administrator view
    const adminView = await readSourceAccess(
      SOURCE,
      { kind: 'administrator' },
      ADMIN_ID,
      new Date('2026-11-17T12:00:10Z'),
      queryable,
    );
    const adminProjects = Object.fromEntries((adminView.projects as any[]).map((p) => [p.id, p]));

    // PROJECT_ACTIVE_HUMAN: explicit ADMIN_ID read preserved, implicit ADMIN_ID write, UNEXPORTED_ADMIN_ID read+write (not delivered), OWNER_HUMAN_ID read+write
    const humanProjGrants = adminProjects[PROJECT_ACTIVE_HUMAN].grants;
    expect(humanProjGrants[0]).toMatchObject({
      subject: { type: 'account', id: ADMIN_ID, label: 'Admin One' },
      operation: 'read',
      addedBy: { kind: 'person', id: OWNER_HUMAN_ID, label: 'Human Owner' },
      approval: { id: APPROVAL_ID, export: 'applied', generation: 3 },
      delivered: true,
      notDeliveredReason: null,
    });
    expect(humanProjGrants.filter((g: any) => g.subject.id === ADMIN_ID)).toHaveLength(2);
    expect(humanProjGrants.find((g: any) => g.subject.id === ADMIN_ID && g.operation === 'write')).toMatchObject({
      addedBy: { kind: 'system' },
      expiresAt: null,
      approval: null,
      delivered: true,
      notDeliveredReason: null,
    });
    expect(humanProjGrants.filter((g: any) => g.subject.id === OWNER_HUMAN_ID)).toEqual([
      expect.objectContaining({
        subject: { type: 'account', id: OWNER_HUMAN_ID, label: 'Human Owner' },
        operation: 'read',
        addedBy: { kind: 'system' },
        expiresAt: null,
        approval: null,
        delivered: true,
        notDeliveredReason: null,
      }),
      expect.objectContaining({
        subject: { type: 'account', id: OWNER_HUMAN_ID, label: 'Human Owner' },
        operation: 'write',
        addedBy: { kind: 'system' },
        expiresAt: null,
        approval: null,
        delivered: true,
        notDeliveredReason: null,
      }),
    ]);
    expect(humanProjGrants.find((g: any) => g.subject.id === UNEXPORTED_ADMIN_ID && g.operation === 'read')).toMatchObject({
      addedBy: { kind: 'system' },
      delivered: false,
      notDeliveredReason: 'subject-not-exported',
    });

    // PROJECT_ACTIVE_GROUP: STEWARD_OWNER_ID receives implicit read+write
    const groupProjGrants = adminProjects[PROJECT_ACTIVE_GROUP].grants;
    expect(groupProjGrants.filter((g: any) => g.subject.id === STEWARD_OWNER_ID).map((g: any) => g.operation)).toEqual(['read', 'write']);

    // PROJECT_ARCHIVED: explicit write grant has notDeliveredReason: 'project-inactive', implicit grants are read-only and delivered
    const archivedGrants = adminProjects[PROJECT_ARCHIVED].grants;
    expect(archivedGrants[0]).toMatchObject({
      subject: { type: 'account', id: PLAIN_USER_ID, label: 'Plain Reader' },
      operation: 'write',
      delivered: false,
      notDeliveredReason: 'project-inactive',
    });
    const archivedImplicit = archivedGrants.slice(1);
    expect(archivedImplicit.every((g: any) => g.operation === 'read')).toBe(true);
    expect(archivedImplicit.find((g: any) => g.subject.id === OWNER_HUMAN_ID)).toMatchObject({
      operation: 'read',
      addedBy: { kind: 'system' },
      delivered: true,
      notDeliveredReason: null,
    });

    // 2. Owner view
    const ownerView = await readSourceAccess(
      SOURCE,
      { kind: 'owner', projectIds: [PROJECT_ACTIVE_HUMAN] },
      OWNER_HUMAN_ID,
      new Date('2026-11-17T12:00:10Z'),
      queryable,
    );
    const ownerProj = (ownerView.projects as any[])[0];
    expect(ownerProj.id).toBe(PROJECT_ACTIVE_HUMAN);
    expect(ownerProj.grants).toEqual([
      {
        subject: { type: 'account', label: 'Admin One' },
        operation: 'read',
        addedBy: 'person',
        expiresAt: null,
        approvalId: APPROVAL_ID,
      },
      {
        subject: { type: 'account', label: 'Admin One' },
        operation: 'write',
        addedBy: 'system',
        expiresAt: null,
        approvalId: null,
      },
      {
        subject: { type: 'account', label: 'Unexported Admin' },
        operation: 'read',
        addedBy: 'system',
        expiresAt: null,
        approvalId: null,
      },
      {
        subject: { type: 'account', label: 'Unexported Admin' },
        operation: 'write',
        addedBy: 'system',
        expiresAt: null,
        approvalId: null,
      },
      {
        subject: { type: 'account', label: 'Human Owner' },
        operation: 'read',
        addedBy: 'system',
        expiresAt: null,
        approvalId: null,
      },
      {
        subject: { type: 'account', label: 'Human Owner' },
        operation: 'write',
        addedBy: 'system',
        expiresAt: null,
        approvalId: null,
      },
    ]);
  });
});
