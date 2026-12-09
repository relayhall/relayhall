// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import axe from 'axe-core';
import { BlueprintUse } from './BlueprintUse';
import { authenticatedFetch } from '../../utils/auth';
import type { BlueprintDetail, BlueprintPreview } from '../../types/blueprint';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const fetcher = vi.mocked(authenticatedFetch);
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body } as Response);

function makeBlueprint(): BlueprintDetail {
  return {
    id: 'bp-use-1',
    key: 'incident-map',
    version: 2,
    name: 'Incident response map',
    summary: 'Pre-fill and preview workflow map.',
    tags: ['incident'],
    projection: 'use',
    status: 'published',
    contentSha256: 'c-sha',
    identitySha256: 'i-sha',
    availableActions: ['instantiate'],
    target: { mode: 'new-project', project: { name: '{{incident_code}}' } },
    counts: { phases: 1, tasks: 3, humanGates: 1, reports: 0 },
    parameters: [
      {
        key: 'incident_code',
        label: 'Incident code',
        promptText: 'Incident code',
        type: 'string',
        required: true,
        order: 1,
      },
      {
        key: 'lead_verifier',
        label: 'Lead verifier',
        promptText: 'Lead verifier',
        type: 'string',
        required: true,
        order: 2,
      },
      {
        key: 'notes',
        label: 'Extra notes',
        promptText: 'Extra notes',
        type: 'text',
        required: false,
        order: 3,
      },
    ],
    references: [],
    document: {
      schemaVersion: 'rh.blueprint/1.0',
      blueprint: {
        key: 'incident-map',
        version: 2,
        name: 'Incident response map',
        summary: 'Pre-fill and preview workflow map.',
        tags: ['incident'],
        provenance: 'human-authored',
      },
      target: { mode: 'new-project', project: { name: '{{incident_code}}' } },
      parameters: [],
      references: [],
      phases: [{ key: 'triage', name: 'Triage' }],
      tasks: [
        {
          key: 'investigate',
          title: 'Investigate {{incident_code}}',
          description: 'Initial triage {{notes}}',
          phase: 'triage',
          status: 'todo',
          priority: 'high',
          roles: { shepherd: 'alice', verifier: '{{lead_verifier}}' },
          defaults: { executionProfile: { service: 'deploy-bot', options: { env: 'staging' } } },
        },
        {
          key: 'remediate',
          title: 'Remediate issue',
          description: 'Execute fix',
          phase: 'triage',
          status: 'todo',
          priority: 'normal',
          verification: 'none',
          roles: {},
          defaults: {},
        },
      ],
      humanGates: [
        {
          key: 'approve-ship',
          title: 'Approve ship {{incident_code}}',
          phase: 'triage',
          decisionPrompt: 'Approve release?',
          decider: '{{lead_verifier}}',
          arms: [{ key: 'go', label: 'Proceed', tasks: ['remediate'] }],
        },
      ],
      reports: [],
      dependencies: [{ task: 'approve-ship', dependsOn: 'investigate' }],
    },
  };
}

function makePreview(): BlueprintPreview {
  return {
    blueprint: { id: 'bp-use-1', key: 'incident-map', version: 2 },
    targetArchived: false,
    plan: {
      target: { mode: 'new-project' },
      project: { name: 'INC-42' },
      phases: [{ key: 'triage', name: 'Triage' }],
      tasks: [
        {
          key: 'investigate',
          title: 'Investigate INC-42',
          description: 'Initial triage Checked logs',
          phaseKey: 'triage',
          status: 'todo',
          priority: 'high',
          autoStart: false,
          roles: {
            shepherdPrincipalId: 'p-alice',
            verifierPrincipalId: 'p-bob',
            shepherdHandle: 'alice',
            verifierHandle: 'bob',
          },
          service: { name: 'deploy-bot' },
        },
        {
          key: 'remediate',
          title: 'Remediate issue',
          description: 'Execute fix',
          phaseKey: 'triage',
          status: 'todo',
          priority: 'normal',
          autoStart: false,
          verificationNone: true,
          roles: {
            shepherdPrincipalId: 'p-bob',
            verifierPrincipalId: null,
            shepherdHandle: 'bob',
            verifierHandle: null,
          },
        },
        {
          key: 'approve-ship',
          title: 'Approve ship INC-42',
          autoStart: false,
        },
      ],
      reports: [],
      dependencies: [{ task: 'approve-ship', dependsOn: 'investigate' }],
      references: [],
      authority: [{ operation: 'task.create', scope: 'tasks:write', allowed: true }],
      humanGates: [
        {
          key: 'approve-ship',
          decider: { handle: 'bob' },
          arms: [{ key: 'go', label: 'Proceed', tasks: ['remediate'] }],
          allParked: true,
          disposition: 'All tasks stay parked until an authorized caller arms the chosen path.',
        },
      ],
      counts: { projects: 1, phases: 1, tasks: 3, reports: 0, dependencies: 1, humanGates: 1 },
      parameterValues: { incident_code: 'INC-42', lead_verifier: 'bob', notes: 'Checked logs' },
      refusals: [],
    },
  };
}

describe('BlueprintUse map, badges, focus highlight, overlays and read-only inspector (BP-USE §4.5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetcher.mockImplementation(async url => {
      const path = String(url).replace(/^\/api/, '');
      if (path.endsWith('/instantiations/preview')) {
        return json({ success: true, ...makePreview() });
      }
      throw new Error(`Unexpected network call: ${path}`);
    });
  });

  afterEach(() => {
    cleanup();
  });

  test('renders pre-fill read-only BlueprintMap, clears Must fill badges as answers are entered, and highlights affected tiles on focus', () => {
    const bp = makeBlueprint();
    const { container } = render(
      <MemoryRouter>
        <BlueprintUse blueprint={bp} onClose={vi.fn()} />
      </MemoryRouter>,
    );

    // Zero network fetches on mount
    expect(fetcher).not.toHaveBeenCalled();

    // Read-only map: no builder mutation controls
    expect(screen.getByRole('region', { name: 'Blueprint workflow canvas' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Task' })).toBeNull();
    expect(screen.queryByRole('button', { name: '+ Gate' })).toBeNull();
    expect(screen.queryByRole('button', { name: '+ Phase' })).toBeNull();

    const investigateTile = container.querySelector('[data-blueprint-node="investigate"]')!;
    const remediateTile = container.querySelector('[data-blueprint-node="remediate"]')!;
    const gateTile = container.querySelector('[data-blueprint-node="approve-ship"]')!;

    // Must fill badges on Task & Gate referencing unfilled required parameters, not on remediate
    expect(within(investigateTile as HTMLElement).getByText('Must fill')).toBeInTheDocument();
    expect(within(gateTile as HTMLElement).getByText('Must fill')).toBeInTheDocument();
    expect(within(remediateTile as HTMLElement).queryByText('Must fill')).toBeNull();

    // Focus parameter -> highlights only affected tiles
    const incidentInput = screen.getByLabelText('Incident code (required)');
    fireEvent.focus(incidentInput);
    expect(investigateTile).toHaveAttribute('data-highlighted', 'true');
    expect(gateTile).toHaveAttribute('data-highlighted', 'true');
    expect(remediateTile).not.toHaveAttribute('data-highlighted', 'true');

    fireEvent.blur(incidentInput);
    expect(investigateTile).not.toHaveAttribute('data-highlighted', 'true');
    expect(gateTile).not.toHaveAttribute('data-highlighted', 'true');

    // Focus optional parameter only used by investigate
    const notesInput = screen.getByLabelText('Extra notes');
    fireEvent.focus(notesInput);
    expect(investigateTile).toHaveAttribute('data-highlighted', 'true');
    expect(gateTile).not.toHaveAttribute('data-highlighted', 'true');

    // Filling both required parameters clears Must fill badges
    fireEvent.change(incidentInput, { target: { value: 'INC-42' } });
    fireEvent.change(screen.getByLabelText('Lead verifier (required)'), { target: { value: 'bob' } });
    expect(within(investigateTile as HTMLElement).queryByText('Must fill')).toBeNull();
    expect(within(gateTile as HTMLElement).queryByText('Must fill')).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  test('clicking tiles pre-preview and post-preview opens read-only TaskForm / Gate inspector with zero extra fetches and overlays resolved preview data', async () => {
    const bp = makeBlueprint();
    const { container } = render(
      <MemoryRouter>
        <BlueprintUse blueprint={bp} onClose={vi.fn()} />
      </MemoryRouter>,
    );

    // Pre-preview click on investigate tile -> read-only TaskForm showing document defaults
    fireEvent.click(screen.getByRole('button', { name: 'Open task Investigate {{incident_code}}' }));
    const preInspector = screen.getByRole('complementary', { name: 'Task inspector: investigate' });
    expect(within(preInspector).getByDisplayValue('Investigate {{incident_code}}')).toBeDisabled();
    expect((within(preInspector).getByLabelText('Shepherd') as HTMLSelectElement)).toBeDisabled();
    expect((within(preInspector).getByLabelText('Shepherd') as HTMLSelectElement).value).toBe('alice');
    expect((within(preInspector).getByLabelText('Assignee Connector') as HTMLSelectElement).value).toBe('deploy-bot');
    expect(fetcher).not.toHaveBeenCalled();

    // Fill answers and preview
    fireEvent.change(screen.getByLabelText('Incident code (required)'), { target: { value: 'INC-42' } });
    fireEvent.change(screen.getByLabelText('Lead verifier (required)'), { target: { value: 'bob' } });
    fireEvent.change(screen.getByLabelText('Extra notes'), { target: { value: 'Checked logs' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview plan' }));
    await screen.findByRole('button', { name: 'Create' });

    // Only the single preview request fired — zero extra fetches from TaskForm
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Post-preview overlays on tiles
    const investigateTile = container.querySelector('[data-blueprint-node="investigate"]') as HTMLElement;
    const remediateTile = container.querySelector('[data-blueprint-node="remediate"]') as HTMLElement;
    const gateTile = container.querySelector('[data-blueprint-node="approve-ship"]') as HTMLElement;

    expect(within(investigateTile).getByText('Shepherd: @alice')).toBeInTheDocument();
    expect(within(investigateTile).getByText('Verifier: @bob')).toBeInTheDocument();
    expect(within(remediateTile).getByText('Shepherd: @bob')).toBeInTheDocument();
    expect(within(remediateTile).getByText('No verification')).toBeInTheDocument();
    expect(within(gateTile).getByText('Decider: @bob')).toBeInTheDocument();
    expect(within(gateTile).getByText('All parked')).toBeInTheDocument();
    expect(within(gateTile).getByText(/All tasks stay parked until an authorized caller/)).toBeInTheDocument();

    // Inspector updates with resolved post-preview values, still read-only, zero extra fetches
    const postInspector = screen.getByRole('complementary', { name: 'Task inspector: investigate' });
    expect(within(postInspector).getByDisplayValue('Investigate INC-42')).toBeDisabled();
    expect((within(postInspector).getByLabelText('Verifier') as HTMLSelectElement).value).toBe('bob');

    // Click gate tile -> read-only Gate disposition/details inspector
    fireEvent.click(screen.getByRole('button', { name: 'Open gate Approve ship INC-42' }));
    const gateInspector = screen.getByRole('complementary', { name: 'Gate inspector: approve-ship' });
    expect(within(gateInspector).getByText('All tasks parked')).toBeInTheDocument();
    expect(within(gateInspector).getByText(/All tasks stay parked until an authorized caller/)).toBeInTheDocument();
    expect(within(gateInspector).getByText(/Proceed/)).toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test('passes axe-core structural checks before preview and with resolved inspector open', async () => {
    const bp = makeBlueprint();
    const { container } = render(
      <MemoryRouter>
        <BlueprintUse blueprint={bp} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    const axeConfig = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(container, axeConfig)).violations).toEqual([]);

    fireEvent.change(screen.getByLabelText('Incident code (required)'), { target: { value: 'INC-42' } });
    fireEvent.change(screen.getByLabelText('Lead verifier (required)'), { target: { value: 'bob' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview plan' }));
    await screen.findByRole('button', { name: 'Create' });
    fireEvent.click(screen.getByRole('button', { name: 'Open task Investigate INC-42' }));
    expect((await axe.run(container, axeConfig)).violations).toEqual([]);
  });

  test('v3.8 §6.5 (X6): preview surfaces per-Task changed-descriptor unitMisfits and blocks Create', async () => {
    const bp = makeBlueprint();
    fetcher.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/preview')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            blueprint: { id: bp.id, key: bp.key, version: bp.version },
            targetArchived: false,
            plan: {
              target: { mode: 'new-project' },
              project: { name: 'Outage' },
              phases: [],
              tasks: [
                {
                  key: 'investigate',
                  title: 'Investigate INC-42',
                  autoStart: false,
                  unitMisfits: [
                    {
                      code: 'UNIT_NOT_IN_DESCRIPTOR',
                      kind: 'unit_missing',
                      role: 'implementer',
                      unitRef: 'legacy-unit',
                      field: 'defaults.executionProfile.unitRef',
                      message: 'Unit legacy-unit is no longer declared by this Connector',
                    },
                  ],
                },
              ],
              reports: [],
              dependencies: [],
              references: [],
              authority: [{ operation: 'project.create', scope: 'projects:write', allowed: true }],
              humanGates: [],
              refusals: [
                {
                  code: 'UNIT_NOT_IN_DESCRIPTOR',
                  error: 'Unit legacy-unit is no longer declared by this Connector',
                  field: 'tasks[0].defaults.executionProfile.unitRef',
                },
              ],
              unitMisfits: [
                {
                  taskKey: 'investigate',
                  code: 'UNIT_NOT_IN_DESCRIPTOR',
                  kind: 'unit_missing',
                  role: 'implementer',
                  unitRef: 'legacy-unit',
                  field: 'defaults.executionProfile.unitRef',
                  message: 'Unit legacy-unit is no longer declared by this Connector',
                },
              ],
              counts: { phases: 1, tasks: 1, reports: 0, humanGates: 0 },
              parameterValues: {},
            },
          }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    });

    render(
      <MemoryRouter>
        <BlueprintUse blueprint={bp} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText('Incident code (required)'), { target: { value: 'INC-42' } });
    fireEvent.change(screen.getByLabelText('Lead verifier (required)'), { target: { value: 'bob' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview plan' }));

    const misfitsHeading = await screen.findByRole('heading', { name: 'Connector descriptor misfits' });
    expect(misfitsHeading).toBeInTheDocument();
    expect(screen.getAllByText(/Unit legacy-unit is no longer declared by this Connector/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  });
});