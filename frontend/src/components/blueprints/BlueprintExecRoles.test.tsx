// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { chooseConnectorValue, connectorValues } from '../tasks/connectorTreeTestUtils';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import axe from 'axe-core';
import { BlueprintBuilderPage } from '../../pages/BlueprintBuilderPage';
import { BlueprintViewer } from './BlueprintViewer';
import { TaskForm } from '../tasks/TaskForm';
import { taskToFormValue, applyFormValueToTask } from './blueprintToMapGraph';
import { authenticatedFetch } from '../../utils/auth';
import type { ConnectorDescriptor, ConnectorSummary } from '../../hooks/useConnectorOptions';
import type { BlueprintDetail, BlueprintDocument } from '../../types/blueprint';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({ scopes: ['blueprints:write', 'blueprints:read', 'blueprints:use'] }),
  usePrincipals: () => ({
    principals: [
      { id: 'u-1', kind: 'human', handle: 'alice', displayName: 'Alice Chen', status: 'active' },
      { id: 'u-2', kind: 'agent', handle: 'bot-verifier', displayName: 'Verifier Bot', status: 'active' },
      { id: 'u-3', kind: 'human', handle: 'bob', displayName: 'Bob Patel', status: 'active' },
    ],
    byId: new Map(),
    byHandle: new Map(),
    loading: false,
    unavailable: false,
    failed: false,
    reload: async () => {},
  }),
}));

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const fetcher = vi.mocked(authenticatedFetch);
const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body } as Response);

const connectors: ConnectorSummary[] = [
  { id: 'svc-impl', slug: 'impl-runner', name: 'Impl Runner', principalId: 'u-1', currentDescriptorVersion: 3 },
  { id: 'svc-shep', slug: 'shepherd-reviewer', name: 'Shepherd Reviewer', principalId: 'u-3', currentDescriptorVersion: 5 },
  { id: 'svc-ver', slug: 'audit-verifier', name: 'Audit Verifier', principalId: 'u-2', currentDescriptorVersion: 2 },
];

const descriptors: Record<string, ConnectorDescriptor> = {
  'Impl Runner': {
    version: 3,
    retired: false,
    contentHash: 'a'.repeat(64),
    units: [{ unitRef: 'worker-fast', label: 'Worker Fast' }, { unitRef: 'worker-gpu', label: 'Worker GPU' }],
    options: [
      {
        key: 'workspaceMode',
        label: 'Workspace mode',
        type: 'enum',
        required: false,
        values: [{ value: 'readonly', label: 'Read only' }, { value: 'write', label: 'Read & write' }],
        default: 'write',
      },
    ],
  },
  'Shepherd Reviewer': {
    version: 5,
    retired: false,
    contentHash: 'b'.repeat(64),
    units: [{ unitRef: 'shep-primary', label: 'Primary Shepherd' }],
    options: [
      { key: 'reviewDepth', label: 'Review depth', type: 'string', required: false, default: 'standard' },
    ],
  },
  'Audit Verifier': {
    version: 2,
    retired: false,
    contentHash: 'c'.repeat(64),
    units: [{ unitRef: 'audit-strict', label: 'Audit Strict' }],
    options: [
      { key: 'strictChecks', label: 'Strict checks', type: 'boolean', required: false, default: true },
    ],
  },
};

function makeDetail(doc: BlueprintDocument): BlueprintDetail {
  return {
    id: 'bp-1',
    key: 'exec-roles-demo',
    version: 1,
    name: 'Exec Roles Demo',
    summary: doc.blueprint.summary ?? '',
    status: 'draft',
    tags: [],
    projection: 'read',
    contentSha256: 'sha-1',
    identitySha256: 'id-1',
    instantiationCount: 0,
    availableActions: ['edit', 'validate', 'publish'],
    target: doc.target,
    counts: {
      phases: doc.phases.length,
      tasks: doc.tasks.length,
      reports: doc.reports.length,
      humanGates: doc.humanGates.length,
    },
    parameters: doc.parameters,
    references: doc.references,
    document: doc,
  };
}

function makeDraftDoc(): BlueprintDocument {
  return {
    schemaVersion: 'rh.blueprint/1.0',
    blueprint: {
      key: 'exec-roles-demo',
      version: 1,
      name: 'Exec Roles Demo',
      summary: 'Tests unified Execution & Roles cards.',
      description: '',
      tags: [],
      provenance: 'human-authored',
    },
    target: { mode: 'new-project', project: { name: 'Demo Project' } },
    parameters: [],
    references: [],
    phases: [{ key: 'build', name: 'Build' }],
    tasks: [
      {
        key: 'implement',
        title: 'Implement core feature',
        phase: 'build',
        status: 'todo',
        priority: 'normal',
        roles: {},
        defaults: {},
      },
    ],
    humanGates: [],
    reports: [],
    dependencies: [],
  };
}

describe('BP-36E9FADD Blueprint unified Execution & Roles (Assignee, Shepherd, Verifier)', () => {
  let savedDocs: BlueprintDocument[];

  beforeEach(() => {
    vi.clearAllMocks();
    savedDocs = [];
    const draft = makeDraftDoc();

    fetcher.mockImplementation(async (url, init) => {
      const path = String(url).replace(/^\/api/, '');
      const method = (init?.method || 'GET').toUpperCase();

      if (path.startsWith('/blueprints/bp-1') && method === 'GET' && !path.endsWith('/validate')) {
        return json({
          success: true,
          blueprint: {
            id: 'bp-1',
            key: 'exec-roles-demo',
            version: 1,
            name: 'Exec Roles Demo',
            summary: draft.blueprint.summary,
            status: 'draft',
            tags: [],
            projection: 'read',
            contentSha256: 'sha-1',
            identitySha256: 'id-1',
            instantiationCount: 0,
            availableActions: ['edit', 'validate', 'publish'],
            target: draft.target,
            counts: { phases: 1, tasks: 1, reports: 0, humanGates: 0 },
            parameters: draft.parameters,
            references: draft.references,
            document: draft,
          },
        });
      }
      if (path === '/blueprints/bp-1/versions/1' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body || '{}')) as BlueprintDocument;
        savedDocs.push(body);
        return json({ success: true, document: body, blueprint: makeDetail(body) });
      }
      if (path === '/projects') return json({ success: true, projects: [] });
      if (path === '/personalities') {
        return json({ success: true, personalities: [{ id: 'p-1', slug: 'pragmatic', name: 'Pragmatic' }] });
      }
      const descMatch = /^\/services\/([^/]+)\/descriptor$/.exec(path);
      if (descMatch) {
        const svc = connectors.find(c => c.id === descMatch[1]);
        const desc = svc ? descriptors[svc.name] : null;
        return json({
          success: true,
          descriptorVersion: {
            version: desc?.version ?? 1,
            contentHash: desc?.contentHash ?? 'd'.repeat(64),
            descriptor: desc ? { units: desc.units, options: desc.options } : { options: [] },
          },
        });
      }
      if (path.startsWith('/services')) return json({ success: true, services: connectors, connectors });
      if (path === '/principals') return json({ success: true, principals: [] });
      if (path === '/blueprints/bp-1/versions/1/validate') {
        return json({ success: true, valid: true, errors: [] });
      }
      throw new Error(`Unexpected fetch: ${method} ${path}`);
    });
  });

  afterEach(() => {
    cleanup();
  });

  test('renders unified 3-card Execution & Roles in Task inspector, edits role Connectors/Units/Model/Effort/Personality/Options, marks fields, and passes axe', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/blueprints/bp-1/versions/1/build/tasks/implement']}>
          <Routes>
            <Route path="/blueprints/:id/versions/:n/build/tasks/:key" element={<BlueprintBuilderPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByDisplayValue('Implement core feature');

    // Legacy split "People" / standalone "Execution defaults" sections are replaced by unified Execution & Roles
    expect(screen.queryByRole('heading', { name: 'People' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Execution defaults' })).toBeNull();

    const execRoles = screen.getByRole('region', { name: 'Execution & Roles' });
    expect(within(execRoles).getByRole('heading', { name: 'Assignee' })).toBeInTheDocument();
    expect(within(execRoles).getByRole('heading', { name: 'Shepherd' })).toBeInTheDocument();
    expect(within(execRoles).getByRole('heading', { name: 'Verifier' })).toBeInTheDocument();

    // Wait for published Connectors to populate the tree pickers before selecting
    const assigneeConnector = screen.getByLabelText('Assignee Connector');
    await waitFor(() => expect(connectorValues(assigneeConnector)).toContain('Impl Runner'));

    // Select Connector for Assignee, Shepherd, and Verifier -> each loads its own Units and Descriptor options
    chooseConnectorValue(assigneeConnector, 'Impl Runner');
    chooseConnectorValue(screen.getByLabelText('Shepherd Connector'), 'Shepherd Reviewer');
    chooseConnectorValue(screen.getByLabelText('Verifier Connector'), 'Audit Verifier');

    // Wait for async descriptor fetch to hydrate options and declared units for all three roles
    expect(await screen.findByLabelText('Workspace mode')).toBeInTheDocument();
    expect(await screen.findByLabelText('Review depth')).toBeInTheDocument();
    expect(await screen.findByLabelText('Strict checks')).toBeInTheDocument();

    const implUnit = screen.getByLabelText('Assignee unit');
    const shepUnit = screen.getByLabelText('Shepherd unit');
    const verUnit = screen.getByLabelText('Verifier unit');
    expect(within(implUnit).getByRole('option', { name: /worker-fast/ })).toBeInTheDocument();
    expect(within(shepUnit).getByRole('option', { name: /shep-primary/ })).toBeInTheDocument();
    expect(within(verUnit).getByRole('option', { name: /audit-strict/ })).toBeInTheDocument();

    fireEvent.change(implUnit, { target: { value: 'worker-gpu' } });
    fireEvent.change(shepUnit, { target: { value: 'shep-primary' } });
    fireEvent.change(verUnit, { target: { value: 'audit-strict' } });

    // Descriptor option controls appear for all three roles
    expect(await screen.findByLabelText('Workspace mode')).toBeInTheDocument();
    expect(await screen.findByLabelText('Review depth')).toBeInTheDocument();
    expect(await screen.findByLabelText('Strict checks')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Review depth'), { target: { value: 'deep' } });

    // Edit Model, Effort, and Personality on Shepherd and Verifier cards
    fireEvent.change(screen.getByLabelText('Shepherd model'), { target: { value: 'claude-sonnet-4' } });
    fireEvent.change(screen.getByLabelText('Shepherd effort'), { target: { value: 'medium' } });
    fireEvent.change(screen.getByLabelText('Shepherd personality'), { target: { value: 'pragmatic' } });

    // Parameterize Shepherd Connector -> Must fill (service-ref) and Shepherd Effort -> Can change (enum)
    fireEvent.change(screen.getByLabelText('Shepherd Connector mark'), { target: { value: 'must-fill' } });
    fireEvent.change(screen.getByLabelText('Shepherd effort mark'), { target: { value: 'can-change' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText('Saved');
    const latest = savedDocs.at(-1)!;
    expect((latest.tasks[0].defaults as Record<string, unknown> | undefined)?.executionProfile).toMatchObject({
      service: 'Impl Runner',
      unitRef: 'worker-gpu',
    });
    expect((latest.tasks[0].roleProfiles as Record<string, unknown> | undefined)?.shepherd).toMatchObject({
      service: '{{field_tasks_0_roleprofiles_shepherd_service}}',
      model: 'claude-sonnet-4',
      effort: '{{field_tasks_0_roleprofiles_shepherd_effort}}',
      personality: 'pragmatic',
    });
    expect((latest.tasks[0].roleProfiles as Record<string, unknown> | undefined)?.verifier).toMatchObject({
      service: 'Audit Verifier',
      unitRef: 'audit-strict',
    });
    expect(latest.parameters.some(p => p.key === 'field_tasks_0_roleprofiles_shepherd_service' && p.type === 'service-ref' && p.required)).toBe(true);
    expect(latest.parameters.some(p => p.key === 'field_tasks_0_roleprofiles_shepherd_effort' && p.type === 'enum' && p.default === 'medium')).toBe(true);

    const axeConfig = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(view.container, axeConfig)).violations).toEqual([]);
  });

  test('taskToFormValue -> applyFormValueToTask -> JSON round-trip preserves all 3 roleProfiles cleanly', () => {
    const base = makeDraftDoc();
    base.tasks[0] = {
      key: 'implement',
      title: 'Implement core feature',
      phase: 'build',
      status: 'todo',
      priority: 'high',
      roles: { intendedAssignee: 'alice', shepherd: 'bob', verifier: 'bot-verifier' },
      defaults: {
        model: 'gpt-5',
        effort: 'high',
        personality: 'pragmatic',
        executionProfile: {
          service: 'Impl Runner',
          unitRef: 'worker-fast',
          options: { workspaceMode: 'write' },
        },
      },
      roleProfiles: {
        implementer: { model: 'gpt-5', effort: 'high', personality: 'pragmatic' },
        shepherd: {
          service: 'Shepherd Reviewer',
          unitRef: 'shep-primary',
          model: 'claude-sonnet-4',
          effort: 'medium',
          personality: 'pragmatic',
          executionProfile: {
            service: 'Shepherd Reviewer',
            unitRef: 'shep-primary',
            options: { reviewDepth: 'deep' },
          },
        },
        verifier: {
          service: 'Audit Verifier',
          unitRef: 'audit-strict',
          model: 'gpt-5-mini',
          effort: 'low',
          executionProfile: {
            service: 'Audit Verifier',
            unitRef: 'audit-strict',
            options: { strictChecks: true },
          },
        },
      },
    };

    const formVal = taskToFormValue(base.tasks[0], base);
    expect(formVal.intendedAssigneeHandle).toBe('alice');
    expect(formVal.implementerUnitRef).toBe('worker-fast');
    expect(formVal.shepherdProfile).toMatchObject({
      serviceName: 'Shepherd Reviewer',
      unitRef: 'shep-primary',
      model: 'claude-sonnet-4',
      effort: 'medium',
      personality: 'pragmatic',
    });
    expect(formVal.verifierProfile).toMatchObject({
      serviceName: 'Audit Verifier',
      unitRef: 'audit-strict',
      model: 'gpt-5-mini',
      effort: 'low',
    });

    const roundTrippedDoc = JSON.parse(JSON.stringify(applyFormValueToTask(base, 'implement', formVal))) as BlueprintDocument;
    const secondForm = taskToFormValue(roundTrippedDoc.tasks[0], roundTrippedDoc);
    expect(secondForm.shepherdProfile).toEqual(formVal.shepherdProfile);
    expect(secondForm.verifierProfile).toEqual(formVal.verifierProfile);
    expect(secondForm.implementerUnitRef).toBe('worker-fast');
    expect(secondForm.intendedAssigneeHandle).toBe('alice');
  });

  test('Show blueprint read-only inspector aligns with 3-card Execution & Roles and parameterized execution options', () => {
    const bp: BlueprintDetail = {
      id: 'bp-show-roles',
      key: 'show-roles',
      version: 2,
      name: 'Show Roles Blueprint',
      summary: 'Read-only role inspection.',
      status: 'published',
      tags: [],
      projection: 'read',
      contentSha256: 'c-1',
      identitySha256: 'i-1',
      instantiationCount: 0,
      availableActions: ['instantiate', 'export'],
      target: { mode: 'new-project', project: { name: 'Roles Project' } },
      counts: { phases: 1, tasks: 1, reports: 0, humanGates: 0 },
      parameters: [
        { key: 'shep_conn', label: 'Shepherd Connector', promptText: 'Which connector?', type: 'service-ref', required: true },
        { key: 'rev_depth', label: 'Review depth', promptText: 'How deep?', type: 'string', required: false, default: 'thorough' },
      ],
      references: [],
      document: {
        schemaVersion: 'rh.blueprint/1.0',
        blueprint: { key: 'show-roles', version: 2, name: 'Show Roles Blueprint', tags: [], provenance: 'human-authored' },
        target: { mode: 'new-project', project: { name: 'Roles Project' } },
        parameters: [
          { key: 'shep_conn', label: 'Shepherd Connector', promptText: 'Which connector?', type: 'service-ref', required: true },
          { key: 'rev_depth', label: 'Review depth', promptText: 'How deep?', type: 'string', required: false, default: 'thorough' },
        ],
        references: [],
        phases: [{ key: 'build', name: 'Build' }],
        tasks: [
          {
            key: 'build-api',
            title: 'Build API',
            phase: 'build',
            roles: { intendedAssignee: 'alice', shepherd: 'bob', verifier: 'bot-verifier' },
            defaults: {
              model: 'gpt-5',
              effort: 'high',
              personality: 'pragmatic',
              executionProfile: { service: 'Impl Runner', unitRef: 'worker-fast', options: { workspaceMode: 'write' } },
            },
            roleProfiles: {
              shepherd: {
                service: '{{shep_conn}}',
                unitRef: 'shep-primary',
                model: 'claude-sonnet-4',
                effort: 'medium',
                executionProfile: { service: '{{shep_conn}}', options: { reviewDepth: '{{rev_depth}}' } },
              },
            },
          },
        ],
        humanGates: [],
        reports: [],
        dependencies: [],
      },
    };

    render(
      <MemoryRouter>
        <BlueprintViewer blueprint={bp} onBack={vi.fn()} />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open task Build API' }));
    const inspector = screen.getByRole('complementary', { name: 'Task details: build-api' });
    const execSection = within(inspector).getByRole('region', { name: 'Execution and roles' });
    expect(within(execSection).getByRole('heading', { name: 'Assignee / Implementer' })).toBeInTheDocument();
    expect(within(execSection).getByRole('heading', { name: 'Shepherd' })).toBeInTheDocument();
    expect(within(execSection).getByRole('heading', { name: 'Verifier' })).toBeInTheDocument();
    expect(within(execSection).getByText('Impl Runner')).toBeInTheDocument();
    expect(within(execSection).getByText('worker-fast')).toBeInTheDocument();
    expect(within(execSection).getByText('shep-primary')).toBeInTheDocument();
    expect(within(execSection).getAllByText('{{shep_conn}}').length).toBeGreaterThanOrEqual(1);
    expect(within(execSection).getAllByText('Required input').length).toBeGreaterThanOrEqual(1);
    expect(within(execSection).getAllByText('Optional editable input').length).toBeGreaterThanOrEqual(1);
    expect(within(execSection).getByText(/Default: thorough/)).toBeInTheDocument();
  });

  test('v3.8 §6.5 (X6): filters unit choices by role, renders unit inputs, and emits rh.blueprint/1.2 on round-trip', () => {
    const unitConnector = {
      id: 'svc-deploy',
      slug: 'deploy-svc',
      name: 'Deploy Service',
      currentDescriptorVersion: 3,
    };
    const unitDescriptor = {
      version: 3,
      retired: false,
      options: [],
      units: [
        {
          unitRef: 'worker-deploy',
          title: 'Deploy Worker Unit',
          roles: ['implementer'],
          inputs: [
            { key: 'branch', label: 'Branch', type: 'string' as const },
            { key: 'dryRun', label: 'Dry run', type: 'boolean' as const },
          ],
        },
        {
          unitRef: 'verifier-only',
          title: 'Verifier Audit Unit',
          roles: ['verifier'],
          inputs: [{ key: 'scope', label: 'Scope', type: 'string' as const }],
        },
      ],
    };

    const doc: BlueprintDocument = {
      schemaVersion: 'rh.blueprint/1.0',
      blueprint: { key: 'x6-bp', version: 1, name: 'X6 BP', summary: '', tags: [] },
      target: { mode: 'new-project', project: { name: 'X6 Project' } },
      parameters: [],
      references: [],
      phases: [{ key: 'build', name: 'Build' }],
      tasks: [
        {
          key: 'implement',
          title: 'Deploy API',
          phase: 'build',
          status: 'todo',
          priority: 'normal',
          roles: {},
          defaults: {
            executionProfile: {
              service: 'Deploy Service',
              unitRef: 'worker-deploy',
              options: {},
              unitInputs: { branch: 'main', dryRun: true },
            },
          },
        },
      ],
      humanGates: [],
      reports: [],
      dependencies: [],
    };

    const val = taskToFormValue(doc.tasks[0], doc);
    const onChange = vi.fn();
    render(
      <TaskForm
        mode="blueprint"
        value={val}
        onChange={onChange}
        options={{
          projects: [],
          phases: [{ id: 'build', name: 'Build', status: 'in-progress', position: 0 }],
          principals: [],
          connectors: [unitConnector],
          personalities: [],
          descriptor: unitDescriptor,
        }}
      />,
    );

    const assigneeSelect = screen.getByLabelText('Assignee unit') as HTMLSelectElement;
    expect(assigneeSelect.textContent).toContain('Deploy Worker Unit (worker-deploy)');
    expect(assigneeSelect.textContent).not.toContain('Verifier Audit Unit');
    expect(screen.getByLabelText('Branch')).toHaveValue('main');
    expect(screen.getByLabelText('Dry run')).toBeChecked();

    const updatedDoc = applyFormValueToTask(doc, 'implement', {
      ...val,
      executionProfile: {
        ...val.executionProfile!,
        unitInputs: { branch: 'release', dryRun: false },
      },
    });
    expect(updatedDoc.schemaVersion).toBe('rh.blueprint/1.2');
    expect((updatedDoc.tasks[0].defaults as any).executionProfile).toEqual({
      service: 'Deploy Service',
      unitRef: 'worker-deploy',
      options: {},
      unitInputs: { branch: 'release', dryRun: false },
    });
  });
});
