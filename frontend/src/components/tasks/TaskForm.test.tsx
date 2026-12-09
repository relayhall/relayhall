// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { authenticatedFetch } from '../../utils/auth';
import { TaskForm, type TaskFormOptionsInput, type TaskFormValue } from './TaskForm';
import { PhaseSelect } from './PhaseSelect';
import ExecutionProfileEditor from './ExecutionProfileEditor';
import AccessVehiclePicker from './AccessVehiclePicker';
import { ReportSearchPicker } from './TaskReportLinksField';
import { useTaskFormOptions } from '../../hooks/useTaskFormOptions';
import { chooseConnectorValue } from './connectorTreeTestUtils';
import { identityRowTexts, identityValues } from '../principals/identityPickerTestUtils';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const fetchMock = vi.mocked(authenticatedFetch);

function makeValue(overrides: Partial<TaskFormValue> = {}): TaskFormValue {
  return {
    title: '',
    description: '',
    definitionOfDone: '',
    constraints: '',
    status: 'todo',
    priority: 'normal',
    projectName: 'RelayHall',
    phaseId: 'ph-1',
    tags: '',
    dueAt: null,
    personalityId: '',
    model: '',
    thinking: '',
    executionProfile: null,
    executionWarrantId: null,
    verifierPrincipalId: null,
    verificationNone: false,
    shepherdHandle: '',
    verifierHandle: '',
    implementerServiceName: '',
    subtasks: [],
    links: [],
    blockedReason: '',
    ...overrides,
  };
}

function makeOptions(overrides: Partial<TaskFormOptionsInput> = {}): TaskFormOptionsInput {
  return {
    projects: [
      {
        id: 'proj-1',
        name: 'RelayHall',
        status: 'active',
        ownerPrincipalId: null,
        defaultVerifierPrincipalId: 'p-proj',
        revision: '1',
        created_at: '',
        updated_at: '',
      },
    ],
    phases: [
      { id: 'ph-1', name: 'Phase One', status: 'in-progress', position: 1, defaultVerifierPrincipalId: 'p-phase' },
      { id: 'ph-arch', name: 'Old Phase', status: 'archived', position: 2, defaultVerifierPrincipalId: 'p-archived' },
    ],
    personalities: [{ id: 'per-1', slug: 'generalist', name: 'Generalist' } as any],
    principals: [
      { id: 'p-proj', kind: 'human', handle: 'alice', displayName: 'Alice Project', status: 'active' },
      { id: 'p-phase', kind: 'human', handle: 'bob', displayName: 'Bob Phase', status: 'active' },
      { id: 'p-archived', kind: 'human', handle: 'archived-v', displayName: 'Archived Verifier', status: 'active' },
      { id: 'p-other', kind: 'human', handle: 'carol', displayName: 'Carol Other', status: 'active' },
      { id: 'p-long', kind: 'human', handle: 'x'.repeat(70), displayName: 'Too Long Handle', status: 'active' },
    ],
    connectors: [
      { id: 'svc-1', slug: 'runner', name: 'Runner Service', currentDescriptorVersion: 3 },
    ],
    connectorsLoading: false,
    connectorsError: null,
    descriptor: {
      version: 3,
      retired: false,
      options: [{ key: 'env', type: 'string', label: 'Environment' }],
    },
    descriptorLoading: false,
    descriptorError: null,
    warrantSuggestions: [],
    warrantSuggestionsLoading: false,
    warrantSuggestionsUnavailable: false,
    reportSearchTerm: '',
    onReportSearchTermChange: vi.fn(),
    reportSearchResults: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Audit Report' }],
    reportsSearching: false,
    reportsError: false,
    ...overrides,
  };
}

beforeEach(() => {
  fetchMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('TaskForm and props-only pickers (BP-FORM §4.1)', () => {
  test('TaskForm performs zero network fetches in task mode and renders People defaults only', () => {
    const onChange = vi.fn();
    render(<TaskForm value={makeValue()} onChange={onChange} mode="task" options={makeOptions()} />);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Shepherd')).toBeInTheDocument();

    const verifierSelect = screen.getByLabelText('Verifier');
    const labels = identityRowTexts(verifierSelect);
    expect(labels.some(l => l?.includes('Bob Phase (Phase default)'))).toBe(true);
    expect(labels.some(l => l?.includes('Alice Project (Project default)'))).toBe(true);
    expect(labels.some(l => l?.includes('Archived Verifier'))).toBe(false);
    expect(labels.some(l => l?.includes('Carol Other'))).toBe(false);
    expect(labels.some(l => l?.includes('No verification'))).toBe(true);
  });

  test('TaskForm blueprint mode renders Shepherd, Verifier, Implementer document pickers with zero fetches', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <TaskForm
        value={makeValue()}
        onChange={onChange}
        mode="blueprint"
        options={makeOptions()}
        fieldAdornment={(field) => <span data-testid={`adorn-${field}`}>mark:{field}</span>}
        lockedFields={{ 'roles.shepherd': 'Shepherd: controlled by gate gate-1 decider' }}
        errorsByField={{ title: 'Title error from validator' }}
      />,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('adorn-title')).toHaveTextContent('mark:title');
    expect(screen.getByRole('alert')).toHaveTextContent('Title error from validator');
    expect(screen.getByText('Shepherd: controlled by gate gate-1 decider')).toBeInTheDocument();
    expect(screen.getByLabelText('Shepherd')).toBeDisabled();

    // Long (>68 char) principal handles are omitted from Blueprint pickers.
    const verifierSelect = screen.getByLabelText('Verifier');
    const verifierOptions = identityValues(verifierSelect);
    expect(verifierOptions).toContain('carol');
    expect(verifierOptions).not.toContain('x'.repeat(70));

    // Selecting Implementer writes Service name (not UUID) into implementerServiceName.
    chooseConnectorValue(screen.getByLabelText('Assignee Connector'), 'Runner Service');
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      implementerServiceName: 'Runner Service',
      executionProfile: expect.objectContaining({ serviceId: 'svc-1', descriptorVersion: 3 }),
    }));

    // Once Implementer is set, Execution section hides the duplicate Service select and renders descriptor options.
    rerender(
      <TaskForm
        value={makeValue({
          implementerServiceName: 'Runner Service',
          executionProfile: { serviceId: 'svc-1', descriptorVersion: 3, options: {} },
        })}
        onChange={onChange}
        mode="blueprint"
        options={makeOptions()}
      />,
    );
    expect(screen.queryByLabelText('Service')).toBeNull();
    expect(screen.getByLabelText('Environment')).toBeInTheDocument();
    expect(screen.getByLabelText('Assignee model')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('switching Blueprint Implementer resets stale options and parameters (BP-FORM N1)', () => {
    const onChange = vi.fn();
    const opts = makeOptions({
      connectors: [
        { id: 'svc-1', slug: 'runner', name: 'Runner Service', currentDescriptorVersion: 3 },
        { id: 'svc-2', slug: 'builder', name: 'Builder Service', currentDescriptorVersion: 5 },
      ],
    });
    render(
      <TaskForm
        value={makeValue({
          implementerServiceName: 'Runner Service',
          executionProfile: {
            serviceId: 'svc-1',
            descriptorVersion: 3,
            options: { env: 'prod' },
            parameters: { env: { region: 'eu' } },
          },
        })}
        onChange={onChange}
        mode="blueprint"
        options={opts}
      />,
    );

    chooseConnectorValue(screen.getByLabelText('Assignee Connector'), 'Builder Service');
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      implementerServiceName: 'Builder Service',
      executionProfile: {
        serviceId: 'svc-2',
        descriptorVersion: 5,
        options: {},
      },
    }));
    const emittedProfile = onChange.mock.calls[0][0].executionProfile;
    expect('parameters' in emittedProfile).toBe(false);
  });

  test('props-only pickers execute zero network fetches when supplied options', () => {
    render(
      <div>
        <PhaseSelect
          projectId="proj-1"
          value="ph-1"
          options={[{ id: 'ph-1', name: 'Phase One', status: 'in-progress', position: 1 }]}
          onChange={() => {}}
        />
        <ExecutionProfileEditor
          value={{ serviceId: 'svc-1', descriptorVersion: 3, options: {} }}
          connectors={[{ id: 'svc-1', slug: 'runner', name: 'Runner Service', currentDescriptorVersion: 3 }]}
          descriptor={{ version: 3, retired: false, options: [{ key: 'env', type: 'string', label: 'Environment' }] }}
          onChange={() => {}}
        />
        <AccessVehiclePicker
          phaseId="ph-1"
          assigned
          value={null}
          suggestions={[{ id: 'w-1', name: 'Warrant One', status: 'active', expiresAt: null, holderHandle: 'runner' }]}
          onChange={() => {}}
        />
        <ReportSearchPicker
          excludeIds={new Set()}
          searchTerm="au"
          onSearchTermChange={() => {}}
          searchResults={[{ id: '11111111-1111-4111-8111-111111111111', title: 'Audit Report' }]}
          onPick={() => {}}
          onDone={() => {}}
        />
      </div>,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText('#1 Phase One')).toBeInTheDocument();
    expect(screen.getByLabelText('Environment')).toBeInTheDocument();
    expect(screen.getByText(/Warrant One/)).toBeInTheDocument();
    expect(screen.getByText('Audit Report')).toBeInTheDocument();
  });

  test('useTaskFormOptions loads defaultVerifierPrincipalId from projects and phases plus principal labels', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/projects')) {
        return new Response(JSON.stringify({
          success: true,
          projects: [{ id: 'proj-1', name: 'RelayHall', defaultVerifierPrincipalId: 'p-proj' }],
        }), { status: 200 });
      }
      if (url.endsWith('/projects/proj-1/phases')) {
        return new Response(JSON.stringify({
          success: true,
          phases: [{ id: 'ph-1', name: 'Phase One', status: 'in-progress', position: 1, defaultVerifierPrincipalId: 'p-phase' }],
        }), { status: 200 });
      }
      if (url.endsWith('/principals')) {
        return new Response(JSON.stringify({
          success: true,
          principals: [{ id: 'p-proj', kind: 'human', handle: 'alice', displayName: 'Alice Project', status: 'active' }],
        }), { status: 200 });
      }
      if (url.endsWith('/personalities')) {
        return new Response(JSON.stringify({ success: true, personalities: [] }), { status: 200 });
      }
      if (url.includes('/services')) {
        return new Response(JSON.stringify({ success: true, services: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    function Probe() {
      const opts = useTaskFormOptions('proj-1');
      return (
        <div>
          <span data-testid="proj-def">{opts.projects[0]?.defaultVerifierPrincipalId ?? ''}</span>
          <span data-testid="phase-def">{opts.phases[0]?.defaultVerifierPrincipalId ?? ''}</span>
          <span data-testid="prin-name">{opts.principals[0]?.displayName ?? ''}</span>
        </div>
      );
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);

    await waitFor(() => {
      expect(screen.getByTestId('proj-def')).toHaveTextContent('p-proj');
      expect(screen.getByTestId('phase-def')).toHaveTextContent('p-phase');
      expect(screen.getByTestId('prin-name')).toHaveTextContent('Alice Project');
    });
  });

  test('v3.8 §5.2/§5.3: TaskForm excludes existing Agents from role pickers and defaults Assignee to Anyone who may take it', () => {
    render(
      <TaskForm
        mode="task"
        value={makeValue({ projectName: 'RelayHall', phaseId: 'ph-1' })}
        onChange={vi.fn()}
        options={makeOptions({
          projects: [{
            id: 'proj-1',
            name: 'RelayHall',
            status: 'active',
            ownerPrincipalId: 'h-1',
            revision: '1',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
            defaultVerifierPrincipalId: 'h-1',
          }],
          phases: [
            { id: 'ph-1', name: 'Phase One', status: 'in-progress', position: 1, defaultVerifierPrincipalId: 'h-1' },
            { id: 'ph-2', name: 'Phase Two', status: 'in-progress', position: 2, defaultVerifierPrincipalId: 'a-1' },
          ],
          principals: [
            { id: 'h-1', kind: 'human', handle: 'alice', displayName: 'Alice Human', status: 'active', parentPrincipalId: null },
            { id: 'a-1', kind: 'agent', handle: 'auto-agent', displayName: 'Auto Agent', status: 'active', parentPrincipalId: 'h-1' },
            { id: 's-1', kind: 'service', handle: 'conn-1', displayName: 'Connector One', status: 'active', parentPrincipalId: 'h-1' },
          ],
        })}
      />,
    );

    const intendedAssignee = screen.getByLabelText('Intended Assignee');
    expect(intendedAssignee.textContent).toContain('Anyone who may take it');
    expect(intendedAssignee.textContent).not.toContain('Auto Agent');
    expect(screen.getByLabelText('Shepherd').textContent).not.toContain('Auto Agent');
    expect(screen.getByLabelText('Verifier').textContent).not.toContain('Auto Agent');
  });
});
