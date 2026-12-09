// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import axe from 'axe-core';
import { BlueprintsPage } from '../../pages/BlueprintsPage';
import { authenticatedFetch } from '../../utils/auth';
import type { BlueprintDetail, BlueprintLedgerRow } from '../../types/blueprint';

vi.setConfig({ testTimeout: 30_000 });

const session = vi.hoisted(() => ({
  scopes: ['blueprints:read', 'blueprints:use'] as string[],
}));

vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({ scopes: session.scopes }),
  usePrincipals: () => ({
    principals: [],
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

function makeThreePhaseBlueprint(): BlueprintDetail {
  return {
    id: 'bp-new-project-setup',
    key: 'new-project-setup',
    version: 3,
    name: 'New project setup',
    summary: 'Three-phase onboarding workflow.',
    tags: ['setup', 'onboarding'],
    projection: 'read',
    status: 'published',
    contentSha256: 'c-sha-v3',
    identitySha256: 'i-sha-v3',
    instantiationCount: 2,
    availableActions: ['instantiate', 'new-version', 'history', 'ledger', 'export'],
    target: { mode: 'new-project', project: { name: '{{project_name}}' } },
    counts: { phases: 3, tasks: 11, reports: 0, humanGates: 1 },
    parameters: [
      {
        key: 'project_name',
        label: 'Project name',
        promptText: 'What is the new Project name?',
        type: 'string',
        required: true,
        order: 1,
      },
      {
        key: 'environment_tier',
        label: 'Environment tier',
        promptText: 'Select default environment tier',
        help: 'Controls default staging checks.',
        type: 'enum',
        required: false,
        default: 'staging',
        constraints: { enum: ['dev', 'staging', 'production'] },
        order: 2,
      },
      {
        key: 'lead_reviewer',
        label: 'Lead reviewer',
        promptText: 'Who decides the readiness gate?',
        type: 'principal-ref',
        required: true,
        order: 3,
      },
    ],
    references: [
      { kind: 'service', name: 'git-runner', requirement: 'required', usedBy: ['init-repo'] },
    ],
    document: {
      schemaVersion: 'rh.blueprint/1.0',
      blueprint: {
        key: 'new-project-setup',
        version: 3,
        name: 'New project setup',
        summary: 'Three-phase onboarding workflow.',
        description: 'Sets up repository, governance, and launch readiness.',
        tags: ['setup', 'onboarding'],
        provenance: 'human-authored',
      },
      target: { mode: 'new-project', project: { name: '{{project_name}}' } },
      parameters: [
        {
          key: 'project_name',
          label: 'Project name',
          promptText: 'What is the new Project name?',
          type: 'string',
          required: true,
          order: 1,
        },
        {
          key: 'environment_tier',
          label: 'Environment tier',
          promptText: 'Select default environment tier',
          help: 'Controls default staging checks.',
          type: 'enum',
          required: false,
          default: 'staging',
          constraints: { enum: ['dev', 'staging', 'production'] },
          order: 2,
        },
        {
          key: 'lead_reviewer',
          label: 'Lead reviewer',
          promptText: 'Who decides the readiness gate?',
          type: 'principal-ref',
          required: true,
          order: 3,
        },
      ],
      references: [
        { kind: 'service', name: 'git-runner', requirement: 'required', usedBy: ['init-repo'] },
      ],
      phases: [
        { key: 'discover', name: 'Discover' },
        { key: 'build', name: 'Build' },
        { key: 'launch', name: 'Launch' },
      ],
      tasks: [
        {
          key: 'scope-charter',
          title: 'Write charter for {{project_name}}',
          description: 'Target tier: {{environment_tier}}',
          phase: 'discover',
          status: 'todo',
          priority: 'high',
          roles: { shepherd: 'alice', verifier: 'bob' },
          defaults: { maxRetries: 2 },
        },
        { key: 'stakeholder-map', title: 'Stakeholder map', phase: 'discover', status: 'todo', priority: 'normal', roles: {} },
        { key: 'risk-register', title: 'Risk register', phase: 'discover', status: 'ideas', priority: 'normal', roles: {} },
        {
          key: 'init-repo',
          title: 'Initialize repository',
          phase: 'build',
          status: 'todo',
          priority: 'high',
          roles: { shepherd: 'alice' },
          defaults: { executionProfile: { service: 'git-runner', options: { branch: 'main' } } },
        },
        { key: 'ci-pipeline', title: 'Configure CI pipeline', phase: 'build', status: 'todo', priority: 'normal', roles: {} },
        { key: 'secrets-policy', title: 'Secrets policy check', phase: 'build', status: 'todo', priority: 'normal', roles: {} },
        { key: 'observability', title: 'Observability setup', phase: 'build', status: 'todo', priority: 'normal', roles: {} },
        { key: 'staging-smoke', title: 'Run smoke tests on {{environment_tier}}', phase: 'launch', status: 'todo', priority: 'high', roles: {} },
        { key: 'docs-handoff', title: 'Publish handoff docs', phase: 'launch', status: 'todo', priority: 'normal', roles: {} },
        { key: 'announce-launch', title: 'Announce launch', phase: 'launch', status: 'todo', priority: 'normal', verification: 'none', roles: {} },
      ],
      humanGates: [
        {
          key: 'readiness-gate',
          title: 'Readiness approval',
          phase: 'launch',
          decisionPrompt: 'Approve launch for {{project_name}}?',
          decider: '{{lead_reviewer}}',
          arms: [{ key: 'go', label: 'Proceed to launch', tasks: ['announce-launch'] }],
        },
      ],
      reports: [],
      dependencies: [
        { task: 'init-repo', dependsOn: 'scope-charter' },
        { task: 'ci-pipeline', dependsOn: 'init-repo' },
        { task: 'staging-smoke', dependsOn: 'ci-pipeline' },
        { task: 'readiness-gate', dependsOn: 'staging-smoke' },
      ],
    },
  };
}

describe('Show blueprint read-only tile viewer (ccc8af0f)', () => {
  let requests: Array<{ path: string; method: string }>;
  let blueprint: BlueprintDetail;
  let ledgerRows: BlueprintLedgerRow[];

  beforeEach(() => {
    vi.clearAllMocks();
    session.scopes = ['blueprints:read', 'blueprints:use'];
    requests = [];
    blueprint = makeThreePhaseBlueprint();
    ledgerRows = [
      {
        id: 'inst-1',
        blueprint_key: 'new-project-setup',
        blueprint_version: 3,
        root_project_id: 'proj-existing',
        actor_principal_id: 'user-1',
        created_at: '2026-12-01T10:00:00Z',
        parameter_projection: {},
        reference_outcomes: [],
        response_snapshot: {
          instantiationId: 'inst-1',
          projectId: 'proj-existing',
          phases: {},
          tasks: {},
          reports: {},
          blueprint: { key: 'new-project-setup', version: 3 },
          warnings: [],
        },
      },
    ];

    fetcher.mockImplementation(async (url, options) => {
      const path = String(url).replace(/^\/api/, '');
      const method = (options?.method || 'GET').toUpperCase();
      requests.push({ path, method });

      if (path === '/blueprints') return json({ success: true, blueprints: [blueprint] });
      if (path === '/blueprints/bp-new-project-setup?version=3' || path === '/blueprints/bp-new-project-setup') {
        return json({ success: true, blueprint });
      }
      if (path === '/blueprints/bp-new-project-setup/instantiations') {
        return json({ success: true, instantiations: ledgerRows });
      }
      throw new Error(`Unexpected request in read-only Show blueprint test: ${method} ${path}`);
    });
  });

  afterEach(() => {
    cleanup();
  });

  test('renders Show blueprint alongside Use Blueprint and New version, opens read-only map, distinguishes required/optional/fixed variables, and leaves version & ledger unchanged', async () => {
    const view = render(
      <MemoryRouter initialEntries={['/blueprints?blueprint=bp-new-project-setup&version=3']}>
        <Routes>
          <Route path="/blueprints" element={<BlueprintsPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const showButton = await screen.findByRole('button', { name: 'Show blueprint' });
    expect(screen.getByRole('button', { name: 'Use Blueprint' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New version' })).toBeInTheDocument();

    const requestCountBeforeOpen = requests.length;
    fireEvent.click(showButton);

    // Map opens in read-only mode with zero extra API calls or mutations
    expect(await screen.findByRole('region', { name: 'Blueprint workflow canvas' })).toBeInTheDocument();
    expect(screen.getByText('Read-only view')).toBeInTheDocument();
    expect(requests.length).toBe(requestCountBeforeOpen);

    // No builder mutation controls exist
    expect(screen.queryByRole('button', { name: '+ Task' })).toBeNull();
    expect(screen.queryByRole('button', { name: '+ Gate' })).toBeNull();
    expect(screen.queryByRole('button', { name: '+ Phase' })).toBeNull();

    // All 3 phases, 10 tasks, and 1 human gate are present
    expect(screen.getByRole('region', { name: 'Discover' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Build' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Launch' })).toBeInTheDocument();
    expect(view.container.querySelectorAll('[data-blueprint-node][data-node-kind="task"]')).toHaveLength(10);
    expect(view.container.querySelectorAll('[data-blueprint-node][data-node-kind="gate"]')).toHaveLength(1);
    expect(view.container.querySelectorAll('[data-edge-kind="dependency"]')).toHaveLength(4);
    expect(view.container.querySelectorAll('[data-edge-kind="implicit-gate"]')).toHaveLength(1);

    // Variables panel distinguishes required input, optional editable input + default + options
    const variablesSection = screen.getByRole('region', { name: 'Blueprint variables and fixed target' });
    expect(within(variablesSection).getAllByText('Required input').length).toBeGreaterThanOrEqual(2);
    expect(within(variablesSection).getByText('Optional editable input')).toBeInTheDocument();
    expect(within(variablesSection).getByText(/Default:/)).toBeInTheDocument();
    expect(within(variablesSection).getByText(/Options: dev, staging, production/)).toBeInTheDocument();

    // Highlight affected tiles for environment_tier
    const highlightButtons = within(variablesSection).getAllByRole('button', { name: 'Highlight affected tiles' });
    fireEvent.click(highlightButtons[1]); // environment_tier (order 2)
    expect(view.container.querySelector('[data-blueprint-node="scope-charter"]')).toHaveAttribute('data-highlighted', 'true');
    expect(view.container.querySelector('[data-blueprint-node="staging-smoke"]')).toHaveAttribute('data-highlighted', 'true');
    expect(view.container.querySelector('[data-blueprint-node="init-repo"]')).not.toHaveAttribute('data-highlighted', 'true');

    // Open a Task tile -> inspects fixed values, required input, optional editable input + default, execution & dependencies
    fireEvent.click(screen.getByRole('button', { name: 'Open task Write charter for {{project_name}}' }));
    const taskInspector = screen.getByRole('complementary', { name: 'Task details: scope-charter' });
    expect(within(taskInspector).getByText('Blueprint template + required input')).toBeInTheDocument();
    expect(within(taskInspector).getByText('Optional editable input')).toBeInTheDocument();
    expect(within(taskInspector).getByText(/Default: staging/)).toBeInTheDocument();
    expect(within(taskInspector).getAllByText('Fixed value supplied by blueprint').length).toBeGreaterThan(0);
    expect(within(taskInspector).getByText('alice')).toBeInTheDocument();
    expect(within(taskInspector).getByText('bob')).toBeInTheDocument();

    // Navigate via Unlocks chip to init-repo and verify Connector details
    fireEvent.click(within(taskInspector).getByRole('button', { name: 'Initialize repository' }));
    const initInspector = screen.getByRole('complementary', { name: 'Task details: init-repo' });
    expect(within(initInspector).getByText('git-runner')).toBeInTheDocument();
    expect(within(initInspector).getByText(/main/)).toBeInTheDocument();

    // Open Human Gate tile -> inspects decider required input, prompt, arms, and dependencies
    fireEvent.click(screen.getByRole('button', { name: 'Open gate Readiness approval' }));
    const gateInspector = screen.getByRole('complementary', { name: 'Human gate details: readiness-gate' });
    expect(within(gateInspector).getByText('Proceed to launch')).toBeInTheDocument();
    expect(within(gateInspector).getByRole('button', { name: 'Announce launch' })).toBeInTheDocument();

    // Axe accessibility check with viewer + inspector open
    const axeConfig = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(view.container, axeConfig)).violations).toEqual([]);

    // Return to version detail page -> version & instantiation history unchanged, zero mutation requests
    fireEvent.click(screen.getByRole('button', { name: 'Back to version detail' }));
    expect(await screen.findByRole('button', { name: 'Show blueprint' })).toBeInTheDocument();
    expect(screen.getAllByText('v3').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('published')).toBeInTheDocument();

    // Check instantiation ledger still shows original 1 entry and zero writes occurred
    fireEvent.click(screen.getByRole('button', { name: 'Instantiation ledger' }));
    expect(await screen.findByText('inst-1')).toBeInTheDocument();
    expect(requests.filter(r => r.method !== 'GET')).toHaveLength(0);
  });

  test('works for a use-only viewer without blueprints:write or blueprints:read', async () => {
    session.scopes = ['blueprints:use'];
    blueprint.projection = 'use';
    blueprint.availableActions = ['instantiate'];

    render(
      <MemoryRouter initialEntries={['/blueprints?blueprint=bp-new-project-setup&version=3']}>
        <Routes>
          <Route path="/blueprints" element={<BlueprintsPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const showButton = await screen.findByRole('button', { name: 'Show blueprint' });
    expect(screen.queryByRole('button', { name: 'New version' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open builder' })).toBeNull();

    fireEvent.click(showButton);
    expect(await screen.findByRole('region', { name: 'Blueprint workflow canvas' })).toBeInTheDocument();
    expect(screen.getByText('Overall sequence & phases')).toBeInTheDocument();
    expect(requests.filter(r => r.method !== 'GET')).toHaveLength(0);
  });
});
