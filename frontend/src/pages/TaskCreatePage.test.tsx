// @vitest-environment jsdom
//
// RH-UI.15 (A5) — routed Task creation (design 986be411 §7, E6; declared
// amendment to 3cdf6e65 §3.7). Pins, on the production TaskCreatePage:
//   - /tasks/new renders the details design language via the SAME section
//     registry (Description, DoD, Constraints, Subtasks, Links content;
//     Placement + Execution rail) with absent sections simply not rendered;
//   - board context pre-fills status/project/phase from the query string;
//   - the create POST carries the CANONICAL structured fields
//     (definitionOfDone/constraints as lists) and the F4 connector gating
//     (a serviceId profile strips board-native model/personality/thinking);
//   - success navigates to the created Task's canonical URL;
//   - Cancel guards unsaved changes;
//   - card b13e5ac9: the Project's inbox phase is preselected with status
//     Ideas while no phase is chosen, an explicit phase/status/backlog choice
//     wins, and an inbox that is not in force is not preselected.

import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { authenticatedFetch } from '../utils/auth';
import { TaskCreatePage } from './TaskCreatePage';
import { clearConnectorOptionCaches } from '../hooks/useConnectorOptions';
import { chooseIdentityValue, identityRowTexts } from '../components/principals/identityPickerTestUtils';

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
// The Project list and the Phase options each test sees (card b13e5ac9).
const fixtures = vi.hoisted(() => ({
  projects: [] as Array<Record<string, unknown>>,
  phases: [] as Array<Record<string, unknown>>,
}));
vi.mock('../components/tasks/ExecutionProfileEditor', () => ({
  __esModule: true,
  default: ({ value, onChange, idPrefix }: any) => (
    <div>
      <button onClick={() => onChange({ serviceId: 'connector-1', descriptorVersion: 2, options: {} })}>
        {`${idPrefix && idPrefix !== 'execution' ? `${idPrefix}: ` : ''}${value?.serviceId ? `connector:${value.serviceId}` : 'Pick connector'}`}
      </button>
      {value?.serviceId ? (
        <label>
          <span>Effort</span>
          <select
            aria-label={`${idPrefix || 'execution'} effort`}
            value={String(value.options?.effort ?? '')}
            onChange={(e) =>
              onChange({
                ...value,
                options: { ...(value.options || {}), effort: e.target.value || undefined },
              })
            }
          >
            <option value="">Default</option>
            <option value="high">high</option>
            <option value="xhigh">xhigh</option>
          </select>
        </label>
      ) : null}
    </div>
  ),
}));
vi.mock('../components/tasks/PhaseSelect', async () => {
  // The in-force rule is the PRODUCTION function; only the network-backed
  // pieces are replaced.
  const actual = await vi.importActual<typeof import('../components/tasks/PhaseSelect')>('../components/tasks/PhaseSelect');
  return {
    inboxPhaseInForce: actual.inboxPhaseInForce,
    usePhaseOptions: (projectId: string | null) => (projectId ? fixtures.phases : []),
    PhaseSelect: ({ value, onChange }: any) => (
      <select aria-label="Phase" value={value} onChange={(event: any) => onChange(event.target.value)}>
        <option value="">No phase</option>
        <option value="phase-1">Phase one</option>
        <option value="phase-inbox">Inbox - to be sorted</option>
      </select>
    ),
    PhaseName: ({ phaseId }: any) => <span>{phaseId}</span>,
  };
});

const created: Array<Record<string, unknown>> = [];

function LocationProbe() {
  const location = useLocation();
  return <><output data-testid="location">{location.pathname}</output><output data-testid="resolution">{JSON.stringify(location.state?.dueAtResolution)}</output><output data-testid="parked">{String(location.state?.createdParkedForAdjustment ?? '')}</output></>;
}

const renderCreate = (entry = '/tasks/new') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/tasks/new" element={<><TaskCreatePage /><LocationProbe /></>} />
          <Route path="/tasks/:taskId" element={<LocationProbe />} />
          <Route path="/tasks" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  clearConnectorOptionCaches();
  created.length = 0;
  fixtures.projects = [{ id: 'p1', name: 'RelayHall' }];
  fixtures.phases = [
    { id: 'phase-1', name: 'Phase one', status: 'in-progress', position: 1, restrictedAccess: false },
    { id: 'phase-inbox', name: 'Inbox - to be sorted', status: 'todo', position: 15, restrictedAccess: false },
  ];
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/projects')) {
      return new Response(JSON.stringify({ success: true, projects: fixtures.projects }), { status: 200 });
    }
    if (url.endsWith('/personalities')) {
      return new Response(JSON.stringify({ success: true, personalities: [{ id: 'per1', slug: 'generalist', name: 'Generalist' }] }), { status: 200 });
    }
    if (url.includes('/services?')) {
      return new Response(JSON.stringify({
        success: true,
        services: [
          {
            id: 'connector-1',
            slug: 'runner-connector',
            name: 'Runner Connector',
            principalId: 'conn-1-p',
            ownerPrincipalId: 'h-1',
            currentDescriptorVersion: 2,
          },
        ],
      }), { status: 200 });
    }
    if (url.endsWith('/principals')) {
      return new Response(JSON.stringify({
        success: true,
        principals: [
          { id: 'h-1', kind: 'human', handle: 'ada', displayName: 'Ada Human', status: 'active', parentPrincipalId: null },
          { id: 'g-1', kind: 'group', handle: 'ops', displayName: 'Ops Group', status: 'active', parentPrincipalId: null },
          { id: 'conn-1-p', kind: 'service', handle: 'runner-connector', displayName: 'Runner Connector', status: 'active', parentPrincipalId: 'h-1' },
        ],
      }), { status: 200 });
    }
    if (url.endsWith('/tasks') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      created.push(body);
      return new Response(JSON.stringify({ success: true, task: { id: '99999999-9999-4999-8999-999999999999', ...body } }), { status: 201 });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('routed create mode (§7)', () => {
  test('renders the registry-ordered create sections in the details design language; absent sections do not render', async () => {
    renderCreate();
    await screen.findByRole('heading', { name: 'Description' });
    // Registry order: Description → Definition of done → Constraints → Subtasks → Links.
    const headings = Array.from(document.querySelectorAll('.task-detail-content-section h2')).map(node => node.textContent?.trim());
    expect(headings).toEqual(['Description', 'Definition of done', 'Constraints', 'Subtasks', 'Links']);
    // Absent sections (Timeline, Reports, Notes, Agent instructions,
    // Verifier settings) simply do not render in create mode.
    expect(screen.queryByText(/Reports & handovers/)).toBeNull();
    expect(screen.queryByText(/Timeline/)).toBeNull();
    expect(document.querySelector('.task-detail-left-rail')).not.toBeNull();
  });

  test('board context pre-fills status, project and phase from the query string', async () => {
    renderCreate('/tasks/new?status=review&project=RelayHall&phaseId=phase-1');
    await waitFor(() => expect((screen.getByLabelText('Project') as HTMLSelectElement).value).toBe('p1'));
    expect((screen.getByLabelText('Status') as HTMLSelectElement).value).toBe('review');
    expect((screen.getByLabelText('Phase') as HTMLSelectElement).value).toBe('phase-1');
  });

  test('the create POST carries the canonical structured fields and lands on the created Task', async () => {
    renderCreate();
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'A5 create' } });
    fireEvent.change(screen.getByLabelText('Description', { selector: 'textarea' }), { target: { value: 'Body' } });
    fireEvent.change(screen.getByLabelText('Definition of done', { selector: 'textarea' }), { target: { value: '- first\n- second' } });
    fireEvent.change(screen.getByLabelText('Constraints', { selector: 'textarea' }), { target: { value: 'only one' } });
    fireEvent.change(screen.getByLabelText('Tags'), { target: { value: 'alpha, beta, alpha' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));

    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({
      title: 'A5 create',
      description: 'Body',
      definitionOfDone: ['first', 'second'],
      constraints: ['only one'],
      tags: ['alpha', 'beta'],
      status: 'todo',
      priority: 'normal',
    });
    // Born parked: create never arms (strategy §2.6 direction).
    expect('autoStart' in created[0]).toBe(false);
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/tasks/99999999-9999-4999-8999-999999999999'));
  });

  test('unified Worker selector hides execution fields for Human/Group and attaches executionProfile for Connector (F4)', async () => {
    renderCreate();
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Connector task' } });
    const workerPicker = await screen.findByLabelText('Worker');
    await waitFor(() => expect(identityRowTexts(workerPicker).some(t => t.includes('Ops Group'))).toBe(true));
    chooseIdentityValue(workerPicker, 'g-1');
    expect(screen.queryByLabelText(/Model|Personality/i)).toBeNull();
    chooseIdentityValue(workerPicker, 'conn-1-p');
    await waitFor(() => expect(screen.getByLabelText('task-create-role-implementer-execution effort')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0].executionProfile).toMatchObject({ serviceId: 'connector-1' });
    expect(created[0].model).toBeUndefined();
  });

  test('per-role execution: filled Connector roles ride POST /tasks as roleProfiles, empty/human ones stay clean (d7d19694)', async () => {
    fixtures.projects = [{ id: 'p1', name: 'RelayHall', defaultVerifierPrincipalId: 'conn-1-p' }];
    renderCreate('/tasks/new?project=RelayHall');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Roles task' } });
    const workerPicker = await screen.findByLabelText('Worker');
    const verifierPicker = await screen.findByLabelText('Verifier');
    await waitFor(() => expect(identityRowTexts(workerPicker).some(t => t.includes('Runner Connector'))).toBe(true));
    chooseIdentityValue(workerPicker, 'conn-1-p');
    chooseIdentityValue(verifierPicker, 'conn-1-p');
    fireEvent.change(await screen.findByLabelText('task-create-role-verifier-execution effort'), { target: { value: 'xhigh' } });
    fireEvent.change(await screen.findByLabelText('task-create-role-implementer-execution effort'), { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0].executionProfile).toMatchObject({ serviceId: 'connector-1' });
    expect(created[0].roleProfiles).toEqual({
      verifier: { serviceId: 'connector-1', descriptorVersion: 2, options: { effort: 'xhigh' }, unitRef: null, model: null, effort: 'xhigh', personalityId: null },
      implementer: { model: null, effort: 'high', personalityId: null },
    });
    expect(created[0].roleProfiles).not.toHaveProperty('shepherd');
  });

  test('a missing title blocks the create with an announced error', async () => {
    renderCreate();
    fireEvent.click(await screen.findByRole('button', { name: 'Create Task' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Title is required');
    expect(created).toHaveLength(0);
  });

  test('a priority-only change is guarded — the snapshot covers every control (review 26176eb3 B1)', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderCreate();
    await screen.findByRole('heading', { name: 'Description' });
    fireEvent.change(screen.getByLabelText('Priority'), { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(confirmSpy).toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/tasks/new');
    confirmSpy.mockRestore();
  });

  test('a due-only change is guarded — the snapshot covers the deadline too (round-1 review F6)', async () => {
    // The snapshot's own comment says EVERY editable value, and `dueAt` was
    // not in it: a form whose only change was a deadline read as clean and
    // the navigation guards discarded it without a word.
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderCreate();
    await screen.findByRole('heading', { name: 'Description' });
    fireEvent.change(screen.getByLabelText('Due'), { target: { value: '2026-12-24T09:00:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(confirmSpy).toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/tasks/new');
    confirmSpy.mockRestore();
  });

  test('an in-progress inline subtask draft is guarded (review 26176eb3 B1)', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderCreate();
    fireEvent.change(await screen.findByLabelText('Add subtask'), { target: { value: 'half-typed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(confirmSpy).toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  test('browser-history traversal is guarded like edit mode (review 26176eb3 B1)', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderCreate();
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'draft' } });
    fireEvent.popState(window, { state: { idx: 0 } });
    expect(confirmSpy).toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  test('Cancel guards unsaved changes', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderCreate();
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(confirmSpy).toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/tasks/new');
    confirmSpy.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/\/tasks$/));
    confirmSpy.mockRestore();
  });
});

describe('the inbox phase is the default placement (card b13e5ac9, Charter v5 §6.1)', () => {
  const withInbox = () => { fixtures.projects = [{ id: 'p1', name: 'RelayHall', inboxPhaseId: 'phase-inbox' }]; };
  const phaseValue = () => (screen.getByLabelText('Phase') as HTMLSelectElement).value;
  const statusValue = () => (screen.getByLabelText('Status') as HTMLSelectElement).value;

  test('no phase chosen: the inbox phase is preselected with status Ideas, and the POST files the Task there', async () => {
    withInbox();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderCreate('/tasks/new?project=RelayHall');
    await waitFor(() => expect(phaseValue()).toBe('phase-inbox'));
    expect(statusValue()).toBe('ideas');
    // A default nobody touched is not unsaved work: Cancel leaves without asking.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  test('the create POST carries the inbox phase and Ideas', async () => {
    withInbox();
    renderCreate('/tasks/new?project=RelayHall');
    await waitFor(() => expect(phaseValue()).toBe('phase-inbox'));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Inbox card' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ project: 'RelayHall', phaseId: 'phase-inbox', status: 'ideas' });
  });

  test('picking the project in the form preselects ITS inbox phase', async () => {
    withInbox();
    renderCreate();
    await screen.findByRole('option', { name: 'RelayHall' });
    expect(phaseValue()).toBe('');
    expect(statusValue()).toBe('todo');
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'p1' } });
    await waitFor(() => expect(phaseValue()).toBe('phase-inbox'));
    expect(statusValue()).toBe('ideas');
  });

  test('an explicit phase wins: the board-context phase is kept and status stays To-Do', async () => {
    withInbox();
    renderCreate('/tasks/new?project=RelayHall&phaseId=phase-1');
    await waitFor(() => expect((screen.getByLabelText('Project') as HTMLSelectElement).value).toBe('p1'));
    expect(phaseValue()).toBe('phase-1');
    expect(statusValue()).toBe('todo');
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Follow-up' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ phaseId: 'phase-1', status: 'todo' });
  });

  test('an explicit status wins in the inbox', async () => {
    withInbox();
    renderCreate('/tasks/new?project=RelayHall&status=todo');
    await waitFor(() => expect(phaseValue()).toBe('phase-inbox'));
    expect(statusValue()).toBe('todo');
  });

  test('choosing "No phase" sends the explicit backlog (null), which the server honours over the inbox', async () => {
    withInbox();
    renderCreate('/tasks/new?project=RelayHall');
    await waitFor(() => expect(phaseValue()).toBe('phase-inbox'));
    fireEvent.change(screen.getByLabelText('Phase'), { target: { value: '' } });
    expect(statusValue()).toBe('todo');
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Backlog card' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0].phaseId).toBeNull();
    expect(created[0].status).toBe('todo');
  });

  test('an inbox phase that is not in force (restricted, or not offered) is not preselected', async () => {
    withInbox();
    fixtures.phases = fixtures.phases.map(phase => (phase.id === 'phase-inbox' ? { ...phase, restrictedAccess: true } : phase));
    renderCreate('/tasks/new?project=RelayHall');
    await waitFor(() => expect((screen.getByLabelText('Project') as HTMLSelectElement).value).toBe('p1'));
    expect(phaseValue()).toBe('');
    expect(statusValue()).toBe('todo');
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Plain card' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));
    await waitFor(() => expect(created).toHaveLength(1));
    // Not chosen, not sent: the server decides, and it suspends the default too.
    expect('phaseId' in created[0]).toBe(false);
  });

  test('a project with no inbox phase keeps the old form: no phase, To-Do', async () => {
    renderCreate('/tasks/new?project=RelayHall');
    await waitFor(() => expect((screen.getByLabelText('Project') as HTMLSelectElement).value).toBe('p1'));
    expect(phaseValue()).toBe('');
    expect(statusValue()).toBe('todo');
  });
});

describe('shared field editors (review 52990b8e B1)', () => {
  test('both surfaces import the shared editors and neither declares a local status/priority vocabulary', async () => {
    const [createSource, formSource, detailSource, editorsSource, textEditorSource, roleSectionSource, roleEditorSource] = await Promise.all([
      import('./TaskCreatePage.tsx?raw'),
      import('../components/tasks/TaskForm.tsx?raw'),
      import('./TaskDetailPage.tsx?raw'),
      import('../components/tasks/taskFieldEditors.tsx?raw'),
      import('../components/tasks/TaskTextSectionEditor.tsx?raw'),
      import('../components/tasks/TaskRoleProfilesSection.tsx?raw'),
      import('../components/tasks/RoleProfileEditor.tsx?raw'),
    ]).then(modules => modules.map(module => (module as any).default as string));
    expect(createSource).toContain('<TaskForm');
    expect(createSource).toContain("from '../components/tasks/taskFieldEditors'");
    expect(createSource).toContain('parseTagsInput');
    for (const source of [formSource, detailSource]) {
      expect(source).toContain("taskFieldEditors");
      expect(source).toContain('StatusSelect');
      expect(source).toContain('PrioritySelect');
      expect(source).toContain('ProjectSelect');
      expect(source).toContain('TagsInput');
      if (source === detailSource) {
        expect(source).toContain("from '../components/tasks/TaskTextSectionEditor'");
        expect(textEditorSource).toContain("from './taskFieldEditors'");
        expect(textEditorSource).toContain('TaskSectionShell');
      } else expect(source).toContain('TaskSectionShell');
      expect(source).not.toContain('const TASK_STATUSES');
      expect(source).not.toContain('const TASK_PRIORITIES');
    }
    expect(formSource).toContain('PersonalitySelect');
    expect(formSource).toContain('ModelInput');
    expect(formSource).toContain('ThinkingSelect');
    expect(detailSource).toContain('TaskRoleProfilesSection');
    expect(roleSectionSource).toContain('RoleProfileEditor');
    expect(roleEditorSource).toContain('ExecutionProfileEditor');
    expect(detailSource).toContain('parseTagsInput');
    // One vocabulary, declared once.
    expect(editorsSource).toContain('TASK_STATUS_OPTIONS');
    expect(editorsSource).toContain('TASK_PRIORITY_OPTIONS');
  });

  test('the create status editor parameterizes archived away instead of forking the vocabulary', async () => {
    renderCreate();
    const statusSelect = await screen.findByLabelText('Status');
    const values = Array.from((statusSelect as HTMLSelectElement).options).map(option => option.value);
    expect(values).toEqual(['ideas', 'todo', 'in-progress', 'review', 'stuck', 'completed']);
  });
});

describe('control kit consumption', () => {
  test('the page consumes the shared Button kit — no raw <button> markup', async () => {
    const pageSource = (await import('./TaskCreatePage.tsx?raw') as any).default as string;
    expect(pageSource).toMatch(/from '\.\.\/components\/Button'/);
    expect(pageSource).not.toMatch(/<button/);
  });

  test('the create-header label rule leaves type and ink to the canonical details-header rule', async () => {
    const fs = await import('fs');
    const cssSource = fs.readFileSync('src/pages/TaskCreatePage.css', 'utf8');
    expect(cssSource.length).toBeGreaterThan(0);
    // The ONE label language (12px tertiary, TaskDetailPage.css) must apply
    // unhidden: the local rule may arrange the row, never re-type or re-ink.
    const labelRule = cssSource.match(/\.task-create-page \.task-detail-page-header-controls label\s*\{[^}]*\}/);
    if (labelRule) {
      expect(labelRule[0]).not.toMatch(/font-size\s*:/);
      expect(labelRule[0]).not.toMatch(/[^-]color\s*:/);
    }
  });
});

test('the create response carries the server-selected offset to the destination page', async () => {
  const fallback = vi.mocked(authenticatedFetch).getMockImplementation()!;
  const resolution = { zone: 'Europe/Warsaw', local: '2026-10-25T02:30:00.000000',
    instant: '2026-10-25T01:30:00.000000Z', offset: '+01:00', offsetSeconds: 3600, chosen: 'postgresql' };
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    if (String(input).endsWith('/tasks') && init?.method === 'POST') {
      return new Response(JSON.stringify({ success: true,
        task: { id: '99999999-9999-4999-8999-999999999999', dueAt: resolution.instant }, dueAtResolution: resolution }), { status: 201 });
    }
    return fallback(input, init);
  });
  renderCreate();
  fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Fold choice' } });
  fireEvent.change(screen.getByLabelText('Due'), { target: { value: '2026-10-25T02:30:00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/tasks/99999999'));
  expect(JSON.parse(screen.getByTestId('resolution').textContent!)).toEqual(resolution);
});

// Card e8abb985 OL-2b (design v0.2 §4.1 row 1, §4.4): a Task born armed whose
// role holds a withdrawn choice is created parked; the create page carries that
// to the Task page as a flag, never the server's free text.
test('a create answer with ROLE_NEEDS_ADJUSTMENT carries the created-parked flag to the Task page', async () => {
  const fallback = vi.mocked(authenticatedFetch).getMockImplementation()!;
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    if (String(input).endsWith('/tasks') && init?.method === 'POST') {
      return new Response(JSON.stringify({ success: true,
        task: { id: '99999999-9999-4999-8999-999999999999', autoStart: false },
        warnings: [{ code: 'ROLE_NEEDS_ADJUSTMENT', message: 'parked', details: { roles: ['implementer'], autoStart: false } }] }), { status: 201 });
    }
    return fallback(input, init);
  });
  renderCreate();
  fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Drifted default' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/tasks/99999999'));
  expect(screen.getByTestId('parked')).toHaveTextContent('true');
});

test('a create answer without that warning carries no created-parked flag', async () => {
  renderCreate();
  fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Clean create' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/tasks/99999999'));
  expect(screen.getByTestId('parked')).toHaveTextContent('');
});

// Card f3322b25 (E767): POST /tasks refuses a `report` entry in `links`, so a
// chosen Report is linked through POST /tasks/{id}/report-links after create.
test('a chosen Report is linked through the Report link door after create, never in the create body', async () => {
  const REPORT = 'abcdef01-2345-4678-9abc-def012345678';
  const linkPosts: Array<{ url: string; body: unknown }> = [];
  const fallback = vi.mocked(authenticatedFetch).getMockImplementation()!;
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.startsWith('/api/reports?')) return new Response(JSON.stringify({ success: true, reports: [{ id: REPORT, title: 'Night evidence' }] }), { status: 200 });
    if (url.endsWith('/report-links') && init?.method === 'POST') {
      linkPosts.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ success: true, alreadyLinked: false }), { status: 201 });
    }
    return fallback(input, init);
  });
  renderCreate();
  fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'With evidence' } });
  fireEvent.change(screen.getByLabelText('Link title'), { target: { value: 'Runbook' } });
  fireEvent.change(screen.getByLabelText('Link URL'), { target: { value: 'https://example.test/runbook' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add link' }));
  fireEvent.click(screen.getByRole('button', { name: 'Link a Report' }));
  fireEvent.change(screen.getByLabelText('Find a Report to link'), { target: { value: 'night' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Link Night evidence' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/tasks/99999999-9999-4999-8999-999999999999'));
  expect(created).toHaveLength(1);
  expect(created[0].links).toEqual([{ title: 'Runbook', url: 'https://example.test/runbook', type: 'reference' }]);
  expect(linkPosts).toEqual([{ url: '/api/tasks/99999999-9999-4999-8999-999999999999/report-links', body: { reportId: REPORT } }]);
});

describe('People section on Task create (BP-FORM §4.1)', () => {
  test('renders read-only Shepherd and offers only Project and Phase default Verifiers plus No verification', async () => {
    fixtures.projects = [{ id: 'p1', name: 'RelayHall', defaultVerifierPrincipalId: 'prin-proj' }];
    fixtures.phases = [
      { id: 'phase-1', name: 'Phase one', status: 'in-progress', position: 1, restrictedAccess: false, defaultVerifierPrincipalId: 'prin-phase' },
    ];
    const fallback = vi.mocked(authenticatedFetch).getMockImplementation()!;
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      if (String(input).endsWith('/principals')) {
        return new Response(JSON.stringify({
          success: true,
          principals: [
            { id: 'prin-proj', kind: 'human', handle: 'alice', displayName: 'Alice Project', status: 'active' },
            { id: 'prin-phase', kind: 'human', handle: 'bob', displayName: 'Bob Phase', status: 'active' },
            { id: 'prin-other', kind: 'human', handle: 'charlie', displayName: 'Charlie Random', status: 'active' },
          ],
        }), { status: 200 });
      }
      return fallback(input, init);
    });

    renderCreate('/tasks/new?project=RelayHall&phaseId=phase-1');
    expect(await screen.findByLabelText('Shepherd')).toBeInTheDocument();
    const verifierSelect = screen.getByLabelText('Verifier');
    fireEvent.click(verifierSelect);
    expect((await screen.findAllByRole('treeitem', { name: /Alice Project/ })).length).toBeGreaterThan(0);
    expect((await screen.findAllByRole('treeitem', { name: /Bob Phase/ })).length).toBeGreaterThan(0);
    fireEvent.click(verifierSelect);
    const optionTexts = identityRowTexts(verifierSelect);
    expect(optionTexts.some(t => t?.includes('Charlie Random'))).toBe(false);
    expect(optionTexts.some(t => t?.includes('No verification'))).toBe(true);

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Default verifier task' } });
    chooseIdentityValue(verifierSelect, 'prin-proj');
    fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));

    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0].verifierPrincipalId).toBe('prin-proj');
    expect(created[0].verificationNone).toBeUndefined();
  });

  test('choosing No verification sends verificationNone: true and omits verifierPrincipalId', async () => {
    renderCreate('/tasks/new?project=RelayHall');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Unverified task' } });
    chooseIdentityValue(screen.getByLabelText('Verifier'), '__none__');
    fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));

    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0].verificationNone).toBe(true);
    expect('verifierPrincipalId' in created[0]).toBe(false);
  });
  test('inbox-phase default fetches warrant suggestions for the inbox phase and queries /services once (BP-FORM B1)', async () => {
    clearConnectorOptionCaches();
    fixtures.projects = [{ id: 'p1', name: 'RelayHall', inboxPhaseId: 'phase-inbox' }];
    const warrantCalls: string[] = [];
    let serviceListCalls = 0;
    const fallback = vi.mocked(authenticatedFetch).getMockImplementation()!;
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/services?')) {
        serviceListCalls += 1;
        return new Response(JSON.stringify({
          success: true,
          services: [
            {
              id: 'connector-1',
              slug: 'runner-connector',
              name: 'Runner Connector',
              principalId: 'conn-1-p',
              ownerPrincipalId: 'h-1',
              currentDescriptorVersion: 2,
            },
          ],
        }), { status: 200 });
      }
      if (url.includes('/warrants/suggestions')) {
        warrantCalls.push(url);
        return new Response(JSON.stringify({
          success: true,
          suggestions: [{ id: 'w-inbox', name: 'Inbox Warrant', status: 'active', expiresAt: null, holderHandle: 'runner' }],
        }), { status: 200 });
      }
      return fallback(input, init);
    });

    renderCreate('/tasks/new?project=RelayHall');
    await waitFor(() => expect((screen.getByLabelText('Phase') as HTMLSelectElement).value).toBe('phase-inbox'));
    const workerPicker = await screen.findByLabelText('Worker');
    await waitFor(() => expect(identityRowTexts(workerPicker).some(t => t.includes('Runner Connector'))).toBe(true));
    chooseIdentityValue(workerPicker, 'conn-1-p');
    await waitFor(() => expect(warrantCalls).toEqual(['/api/warrants/suggestions?phaseId=phase-inbox']));
    const workerCard = screen.getByRole('region', { name: 'Worker role' });
    fireEvent.click(workerCard.querySelector('input[type="radio"][value="warrant"]')!);
    const warrantBtn = await screen.findByRole('button', { name: /Worker warrant/ });
    fireEvent.click(warrantBtn);
    await waitFor(() => expect(screen.getByRole('option', { name: /Inbox Warrant/ })).toBeInTheDocument());
    expect(serviceListCalls).toBe(1);
  });

  test('allows selecting an active Group for Shepherd and Verifier in Task Create (Wave 19 Track A)', async () => {
    fixtures.projects = [{ id: 'p1', name: 'RelayHall', defaultVerifierPrincipalId: 'g-1' }];
    renderCreate('/tasks/new?project=RelayHall');
    const shepherdPicker = await screen.findByLabelText('Shepherd');
    const verifierPicker = await screen.findByLabelText('Verifier');

    await waitFor(() => expect(identityRowTexts(shepherdPicker).some(t => t.includes('Ops Group'))).toBe(true));
    await waitFor(() => expect(identityRowTexts(verifierPicker).some(t => t.includes('Ops Group'))).toBe(true));

    chooseIdentityValue(shepherdPicker, 'g-1');
    chooseIdentityValue(verifierPicker, 'g-1');
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Group Shepherd & Verifier' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));

    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0].shepherdPrincipalId).toBe('g-1');
    expect(created[0].verifierPrincipalId).toBe('g-1');
  });
});

