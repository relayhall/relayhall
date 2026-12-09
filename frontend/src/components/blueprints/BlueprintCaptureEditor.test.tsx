// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TaskForm } from '../tasks/TaskForm';
import { FieldMarkAdornment } from './FieldMarkAdornment';
import { BlueprintReferencesPanel } from './BlueprintReferencesPanel';
import { BlueprintCapture } from './BlueprintCapture';
import { applyFormValueToTask, taskToFormValue } from './blueprintToMapGraph';
import {
  buildServiceCatalogFromConnectors,
  type BlueprintPath,
} from './blueprintMarks';
import type { BlueprintDocument } from '../../types/blueprint';
import type { ConnectorDescriptor, ConnectorSummary } from '../../hooks/useConnectorOptions';
import { authenticatedFetch } from '../../utils/auth';
import { chooseIdentityValue } from '../principals/identityPickerTestUtils';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const fixture = (): BlueprintDocument => ({
  schemaVersion: 'rh.blueprint/1.0',
  blueprint: { key: 'sample', version: 1, name: 'Sample' },
  parameters: [],
  target: { mode: 'new-project', project: { name: 'Project' } },
  references: [],
  phases: [],
  tasks: [
    {
      key: 'task-1',
      title: 'Inspect',
      description: 'Review evidence',
      priority: 'high',
      roles: {},
      subtasks: [{ text: 'Check result' }],
      defaults: { maxRetries: 3 },
    },
  ],
  humanGates: [],
  reports: [],
  dependencies: [],
});

function TaskMarksHarness({
  initial,
  onDocChange,
  descriptor = null,
  connectors = [],
}: {
  initial: BlueprintDocument;
  onDocChange: (doc: BlueprintDocument) => void;
  descriptor?: ConnectorDescriptor | null;
  connectors?: ConnectorSummary[];
}) {
  const [doc, setDoc] = useState(initial);
  const commit = (next: BlueprintDocument) => {
    setDoc(next);
    onDocChange(next);
  };
  const task = doc.tasks[0];
  const formValue = taskToFormValue(task, doc);
  const catalog = buildServiceCatalogFromConnectors(
    connectors,
    formValue.implementerServiceName,
    descriptor,
  );

  const pathForField = (field: string): { path: BlueprintPath; label: string; fallback?: unknown } | null => {
    if (field === 'title') return { path: ['tasks', 0, 'title'], label: 'Title' };
    if (field === 'description') return { path: ['tasks', 0, 'description'], label: 'Description' };
    if (field === 'priority') return { path: ['tasks', 0, 'priority'], label: 'Priority', fallback: 'normal' };
    if (field === 'roles.shepherd') return { path: ['tasks', 0, 'roles', 'shepherd'], label: 'Shepherd' };
    if (field === 'defaults.executionProfile.service') {
      return { path: ['tasks', 0, 'defaults', 'executionProfile', 'service'], label: 'Implementer' };
    }
    const listMatch = /^(definitionOfDone|successCriteria|constraints)\.(\d+)$/.exec(field);
    if (listMatch) {
      return {
        path: ['tasks', 0, listMatch[1], Number(listMatch[2])],
        label: `${listMatch[1]} ${Number(listMatch[2]) + 1}`,
      };
    }
    if (field.startsWith('defaults.executionProfile.options.')) {
      const optKey = field.slice('defaults.executionProfile.options.'.length);
      const opt = descriptor?.options.find(o => o.key === optKey);
      return {
        path: ['tasks', 0, 'defaults', 'executionProfile', 'options', optKey],
        label: opt?.label || optKey,
      };
    }
    if (field.startsWith('defaults.executionProfile.parameters.')) {
      const rest = field.slice('defaults.executionProfile.parameters.'.length);
      const dot = rest.indexOf('.');
      const optKey = rest.slice(0, dot);
      const paramKey = rest.slice(dot + 1);
      const param = descriptor?.options.find(o => o.key === optKey)?.parameters?.find(p => p.key === paramKey);
      return {
        path: ['tasks', 0, 'defaults', 'executionProfile', 'parameters', optKey, paramKey],
        label: param?.label || paramKey,
      };
    }
    return null;
  };

  return (
    <div>
      <TaskForm
        value={formValue}
        onChange={nextForm => commit(applyFormValueToTask(doc, 'task-1', nextForm, catalog))}
        mode="blueprint"
        options={{
          projects: [],
          phases: [],
          personalities: [{ id: 'p-1', slug: 'generalist', name: 'Generalist' } as any],
          principals: [{ id: 'u-1', kind: 'human', handle: 'alice', displayName: 'Alice', status: 'active' }],
          connectors,
          descriptor,
        }}
        fieldAdornment={field => {
          const target = pathForField(field);
          if (!target) return null;
          return (
            <FieldMarkAdornment
              document={doc}
              path={target.path}
              fieldLabel={target.label}
              onChangeDocument={commit}
              context={{ descriptor }}
              referenceCatalog={catalog}
              fallbackValue={target.fallback}
            />
          );
        }}
      />
      <BlueprintReferencesPanel references={doc.references} />
    </div>
  );
}

describe('capture and shared builder marking', () => {
  test('three marks author typed parameters while fixed fields stay unchanged and -ref omits defaults', () => {
    let current = fixture();
    render(<TaskMarksHarness initial={current} onDocChange={next => { current = next; }} />);

    // Description -> Must fill (required: true, omits default)
    fireEvent.change(screen.getByLabelText('Description mark'), { target: { value: 'must-fill' } });
    expect(current.tasks[0].description).toBe('{{field_tasks_0_description}}');
    expect(current.parameters[0]).toMatchObject({
      key: 'field_tasks_0_description',
      required: true,
      type: 'text',
    });
    expect('default' in current.parameters[0]).toBe(false);
    expect(current.tasks[0].title).toBe('Inspect');

    // Description -> Can change (required: false, restores/keeps Default)
    fireEvent.change(screen.getByLabelText('Description mark'), { target: { value: 'can-change' } });
    expect(current.parameters[0].required).toBe(false);
    fireEvent.change(screen.getByLabelText('Description default'), { target: { value: 'Review evidence' } });
    expect(current.parameters[0].default).toBe('Review evidence');
    expect(screen.getByText(/Default: Review evidence/)).toBeInTheDocument();

    // Description -> Fixed (restores literal and prunes orphaned parameter)
    fireEvent.change(screen.getByLabelText('Description mark'), { target: { value: 'fixed' } });
    expect(current.tasks[0].description).toBe('Review evidence');
    expect(current.parameters).toHaveLength(0);

    // Priority -> Can change (enum constraints + default)
    fireEvent.change(screen.getByLabelText('Priority mark'), { target: { value: 'can-change' } });
    expect(current.parameters[0]).toMatchObject({
      type: 'enum',
      required: false,
      default: 'high',
      constraints: { enum: ['urgent', 'high', 'normal', 'low', 'someday'] },
    });

    // Shepherd -> Fixed writes principal handle + references[], then Can change omits default & prunes references[]
    chooseIdentityValue(screen.getByLabelText('Shepherd'), 'alice');
    expect(current.references).toEqual([
      { kind: 'principal', name: 'alice', requirement: 'required', usedBy: ['task-1'] },
    ]);
    expect(screen.getByText('alice')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Shepherd mark'), { target: { value: 'can-change' } });
    const shepherdParam = current.parameters.find(p => p.type === 'principal-ref');
    expect(shepherdParam?.required).toBe(false);
    expect('default' in shepherdParam!).toBe(false);
    expect(current.references).toEqual([]);
  });

  test('ordinary TaskForm saves a fixed field without adding parameters', () => {
    let current = fixture();
    render(<TaskMarksHarness initial={current} onDocChange={next => { current = next; }} />);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Inspect the result' } });
    expect(current.tasks[0].title).toBe('Inspect the result');
    expect(current.parameters).toHaveLength(0);
  });

  test('capture posts the selected Phase and renders server refusal without losing the name', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ success: false, error: 'Phase unavailable', code: 'BLUEPRINT_CAPTURE_NOT_FOUND' }),
    } as Response);
    render(<MemoryRouter><BlueprintCapture phaseId="phase-one" projectId="project-one" phaseName="Delivery" onClose={() => {}} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Save draft Blueprint' }));
    await screen.findByRole('alert');
    expect((screen.getByLabelText('Blueprint name') as HTMLInputElement).value).toBe('Delivery');
    expect(JSON.parse(String(vi.mocked(authenticatedFetch).mock.calls[0][1]?.body))).toEqual({
      phaseId: 'phase-one',
      projectId: 'project-one',
      name: 'Delivery',
    });
  });

  test('connector options enforce descriptor string allow-list while non-string options stay disabled', () => {
    const doc = fixture();
    doc.tasks[0].defaults = {
      executionProfile: {
        service: 'Worker Service',
        options: { retries: 2, enabled: true, mode: 'review', branch: 'main' },
        parameters: { branch: { prefix: 'feat/', count: 2 } },
      },
    };
    const connectors: ConnectorSummary[] = [
      { id: 'svc-1', slug: 'worker', name: 'Worker Service', currentDescriptorVersion: 4 },
    ];
    const descriptor: ConnectorDescriptor = {
      version: 4,
      contentHash: 'c'.repeat(64),
      retired: false,
      options: [
        { key: 'retries', type: 'number', label: 'Retries' },
        { key: 'enabled', type: 'boolean', label: 'Enabled' },
        { key: 'mode', type: 'enum', label: 'Mode', values: [{ value: 'review' }] },
        {
          key: 'branch',
          type: 'string',
          label: 'Branch',
          parameters: [
            { key: 'prefix', type: 'string', label: 'Prefix' },
            { key: 'count', type: 'number', label: 'Count' },
          ],
        },
      ],
    };

    let current = doc;
    render(
      <TaskMarksHarness
        initial={current}
        onDocChange={next => { current = next; }}
        connectors={connectors}
        descriptor={descriptor}
      />,
    );

    expect((screen.getByLabelText('Retries mark') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByLabelText('Enabled mark') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByLabelText('Mode mark') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByLabelText('Count mark') as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getAllByText(/Only string connector options can be marked/)).toHaveLength(4);

    // String option and string nested parameter ARE markable
    expect((screen.getByLabelText('Branch mark') as HTMLSelectElement).disabled).toBe(false);
    expect((screen.getByLabelText('Prefix mark') as HTMLSelectElement).disabled).toBe(false);

    fireEvent.change(screen.getByLabelText('Branch mark'), { target: { value: 'can-change' } });
    fireEvent.change(screen.getByLabelText('Prefix mark'), { target: { value: 'must-fill' } });
    expect((current.tasks[0].defaults as any).executionProfile.options.branch).toBe(
      '{{field_tasks_0_defaults_executionprofile_options_branch}}',
    );
    expect((current.tasks[0].defaults as any).executionProfile.parameters.branch.prefix).toBe(
      '{{field_tasks_0_defaults_executionprofile_parameters_branch_prefix}}',
    );
  });

  test('empty structured lists can add and parameterize their first item without losing list shape', () => {
    let current = fixture();
    current.tasks[0].definitionOfDone = [];
    current.tasks[0].successCriteria = [];
    current.tasks[0].constraints = [];

    render(<TaskMarksHarness initial={current} onDocChange={next => { current = next; }} />);

    for (const field of ['definitionOfDone', 'successCriteria', 'constraints'] as const) {
      fireEvent.click(screen.getByRole('button', { name: `Add ${field} item` }));
      fireEvent.change(screen.getByLabelText(`${field} 1 mark`), { target: { value: 'must-fill' } });
      expect(current.tasks[0][field]).toEqual([`{{field_tasks_0_${field.toLowerCase()}_0}}`]);
    }
  });

  test('v3.8 §6.5 (X6): BlueprintCapture forwards omitted non-text unit inputs to Blueprints landing state', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        success: true,
        blueprint: { id: 'bp-cap-1', version: 1 },
        omittedUnitInputs: [
          {
            taskKey: 'task-1',
            role: 'implementer',
            unitRef: 'deploy-web',
            key: 'dryRun',
            type: 'boolean',
            label: 'Dry run',
          },
        ],
      }),
    } as Response);

    function CapturedLanding() {
      const loc = useLocation();
      const state = loc.state as { omittedUnitInputs?: Array<{ key: string; type: string }> } | null;
      return <div data-testid="captured-omitted">{JSON.stringify(state?.omittedUnitInputs ?? [])}</div>;
    }

    render(
      <MemoryRouter initialEntries={['/phases']}>
        <Routes>
          <Route
            path="/phases"
            element={<BlueprintCapture phaseId="phase-one" projectId="project-one" phaseName="Delivery" onClose={() => {}} />}
          />
          <Route path="/blueprints" element={<CapturedLanding />} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save draft Blueprint' }));
    const landing = await screen.findByTestId('captured-omitted');
    expect(landing.textContent).toContain('dryRun');
    expect(landing.textContent).toContain('boolean');
  });
});
