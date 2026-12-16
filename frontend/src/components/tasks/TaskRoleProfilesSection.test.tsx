// @vitest-environment jsdom
// Card d7d19694 (E1190 S1): the Task detail's per-role execution panels write
// only through PATCH /tasks/:id, never name the Assignee's Connector, and show
// the server's refusal verbatim.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/auth';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import { TaskRoleProfilesSection } from './TaskRoleProfilesSection';
import type { Task } from '../../types/task';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: vi.fn(),
  usePrincipals: () => ({ principals: [], loading: false, error: null }),
}));
vi.mock('../../hooks/useConnectorOptions', () => ({
  useConnectors: () => ({
    connectors: [
      { id: 'svc-1', slug: 'review', name: 'Review Connector', principalId: 'svc-1-p', ownerPrincipalId: 'acct-1', currentDescriptorVersion: 2 },
      { id: 'svc-empty', slug: 'plain', name: 'Plain Connector', principalId: 'svc-empty-p', ownerPrincipalId: 'acct-1', currentDescriptorVersion: 1 },
    ],
    loading: false,
    error: null,
  }),
  useConnectorDescriptor: (serviceId: string | null) => ({
    descriptor: serviceId === 'svc-empty'
      ? { version: 1, retired: false, options: [] }
      : {
          version: 2,
          retired: false,
          options: [
            { key: 'model', type: 'string', label: 'Model' },
            {
              key: 'effort',
              type: 'enum',
              label: 'Effort',
              values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }],
            },
          ],
        },
    loading: false,
    error: null,
  }),
}));

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const SHEPHERD = '22222222-2222-4222-8222-222222222222';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const baseTask = {
  id: TASK_ID,
  title: 'Role profiles',
  status: 'todo',
  priority: 'normal',
  model: 'build-model',
  thinking: 'medium',
  personalityId: null,
  shepherdPrincipalId: SHEPHERD,
  executionProfile: { serviceId: 'svc-1', descriptorVersion: 2, options: {} },
  roleProfiles: {
    implementer: { role: 'implementer', serviceId: 'svc-1', descriptorVersion: 2, unitRef: 'build', model: 'build-model', effort: 'medium', personalityId: null },
    shepherd: { role: 'shepherd', serviceId: 'svc-1', descriptorVersion: 2, options: { model: 'watch-model', effort: 'low' }, model: 'watch-model', effort: 'low', personalityId: null },
    verifier: { role: 'verifier', serviceId: 'svc-1', descriptorVersion: 2, unitRef: null, options: { model: 'review-model', effort: 'xhigh' }, model: 'review-model', effort: 'xhigh', personalityId: 'p-1' },
  },
} as unknown as Task;

function renderSection(task: Task = baseTask, projectId: string | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TaskRoleProfilesSection task={task} personalities={[{ id: 'p-1', name: 'Reviewer' }]} projectId={projectId} />
    </QueryClientProvider>,
  );
}

const panel = (name: string) => screen.getByRole('region', { name });
const lastPatchBody = () => {
  const call = vi.mocked(authenticatedFetch).mock.calls.find(([, init]) => init?.method === 'PATCH');
  expect(call?.[0]).toBe(`/api/tasks/${TASK_ID}`);
  return JSON.parse(String(call?.[1]?.body));
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(useMyPrincipal).mockReturnValue({ me: { id: ADMIN, role: 'admin', kind: 'human' }, scopes: [] } as never);
});
afterEach(() => { cleanup(); });

describe('per-role execution panels on Task detail', () => {
  test('show each role\'s stored profile under its own heading', () => {
    renderSection();
    expect(within(panel('Worker role')).getByText('Review Connector · v2')).toBeInTheDocument();
    expect(within(panel('Worker role')).getByText('build')).toBeInTheDocument();
    expect(within(panel('Shepherd role')).getByText('watch-model')).toBeInTheDocument();
    expect(within(panel('Verifier role')).getByText('xhigh')).toBeInTheDocument();
    expect(within(panel('Verifier role')).getByText('Reviewer')).toBeInTheDocument();
  });

  test('a Verifier save sends the whole profile as roleProfiles.verifier on PATCH /tasks/:id', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(json({ success: true, task: baseTask }));
    renderSection();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Verifier execution' }));
    const verPanel = panel('Verifier role');
    fireEvent.change(within(verPanel).getByLabelText('Effort'), { target: { value: 'max' } });
    fireEvent.change(within(verPanel).getByLabelText('Model'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Verifier execution' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save Verifier execution' })).not.toBeInTheDocument());
    expect(lastPatchBody()).toEqual({
      roleProfiles: {
        verifier: {
          serviceId: 'svc-1', descriptorVersion: 2, options: { effort: 'max' }, unitRef: null,
          model: null, effort: 'max', personalityId: 'p-1',
        },
      },
    });
  });

  test('the Worker capability editor never renders a duplicate Connector select and saves descriptor options cleanly', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(json({ success: true, task: baseTask }));
    renderSection();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Worker execution' }));
    expect(screen.queryByLabelText('Worker Connector')).not.toBeInTheDocument();
    const impPanel = panel('Worker role');
    fireEvent.change(within(impPanel).getByLabelText('Effort'), { target: { value: 'xhigh' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Worker execution' }));
    await waitFor(() => expect(vi.mocked(authenticatedFetch)).toHaveBeenCalled());
    const body = lastPatchBody();
    expect(body.roleProfiles.implementer).toMatchObject({ serviceId: 'svc-1', effort: 'xhigh' });
  });

  test('a refusal stays on the panel, verbatim with its code, and the editor stays open', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(json({
      success: false, code: 'ROLE_PROFILE_ASSIGNMENT_CONFLICT',
      error: 'name the implementer Connector once: in roleProfiles.implementer.serviceId or in executionProfile, not both',
    }, 422));
    renderSection();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Shepherd execution' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Shepherd execution' }));
    const alert = await within(panel('Shepherd role')).findByRole('alert');
    expect(alert).toHaveTextContent('name the implementer Connector once');
    expect(alert).toHaveTextContent('(ROLE_PROFILE_ASSIGNMENT_CONFLICT)');
    expect(screen.getByRole('button', { name: 'Save Shepherd execution' })).toBeInTheDocument();
    await waitFor(() => expect(alert).toHaveFocus());
  });

  test('an Assignee-only viewer is not offered the Verifier editor; the account owner is (V-54 C3)', () => {
    const ASSIGNEE = '44444444-4444-4444-8444-444444444444';
    const OWNER = '55555555-5555-4555-8555-555555555555';
    const task = { ...baseTask, assigneePrincipalId: ASSIGNEE, accountOwnerPrincipalId: OWNER } as unknown as Task;
    vi.mocked(useMyPrincipal).mockReturnValue({ me: { id: ASSIGNEE, role: 'member', kind: 'human' }, scopes: [] } as never);
    renderSection(task);
    expect(screen.queryByRole('button', { name: 'Edit Verifier execution' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Worker execution' })).toBeInTheDocument();
    cleanup();
    vi.mocked(useMyPrincipal).mockReturnValue({ me: { id: OWNER, role: 'member', kind: 'human' }, scopes: [] } as never);
    renderSection(task);
    expect(screen.getByRole('button', { name: 'Edit Verifier execution' })).toBeInTheDocument();
  });

  test('an unknown viewer is not offered the Verifier editor (fail closed, V-54 C3)', () => {
    vi.mocked(useMyPrincipal).mockReturnValue({ me: null, scopes: null } as never);
    renderSection();
    expect(screen.queryByRole('button', { name: 'Edit Verifier execution' })).not.toBeInTheDocument();
  });

  test('the Task\'s Shepherd is offered the Assignee\'s model and effort only; the server still decides', async () => {
    vi.mocked(useMyPrincipal).mockReturnValue({ me: { id: SHEPHERD, role: 'member', kind: 'human' }, scopes: [] } as never);
    vi.mocked(authenticatedFetch).mockResolvedValue(json({ success: false, code: 'TASK_ROLE_REQUIRED', error: 'Shepherd may not do that' }, 403));
    renderSection();
    expect(screen.queryByRole('button', { name: 'Edit Shepherd execution' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit Verifier execution' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Worker execution' }));
    expect(screen.queryByLabelText('Worker personality')).not.toBeInTheDocument();
    const impPanel = panel('Worker role');
    fireEvent.change(within(impPanel).getByLabelText('Model'), { target: { value: 'bigger-model' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Worker execution' }));
    const alert = await within(panel('Worker role')).findByRole('alert');
    expect(lastPatchBody()).toEqual({ model: 'bigger-model' });
    expect(alert).toHaveTextContent('Shepherd may not do that (TASK_ROLE_REQUIRED)');
  });

  test('orders Who executes -> Execution (Connectors only) -> Permission uniformly across Worker, Shepherd, Verifier', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const roleTask: Task = {
      ...baseTask,
      assigneePrincipalId: 'group-1',
      ownerPrincipalId: 'group-1',
      intendedAssigneePrincipalId: 'group-1',
      executionProfile: undefined,
      shepherdPrincipalId: 'human-shepherd',
      verifierPrincipalId: 'conn-verifier',
      roleProfiles: {
        verifier: { serviceId: 'svc-1', descriptorVersion: 2, options: { model: 'v-model', effort: 'max' }, model: 'v-model', effort: 'max' },
      },
      rolePermissions: {
        verifier: { mode: 'auto', state: 'under a Warrant', warrant: { id: 'w-1', name: 'Verify Warrant' } },
      },
    };
    render(
      <QueryClientProvider client={qc}>
        <TaskRoleProfilesSection
          task={roleTask}
          personalities={[{ id: 'p-1', name: 'Reviewer' }]}
          unified={{
            assigneeIdentity: <span>Ops Group</span>,
            shepherdIdentity: <span>Alice (Person)</span>,
            verifierIdentity: <span>Verifying Connector</span>,
            principals: [
              { id: 'group-1', kind: 'group', status: 'active' },
              { id: 'human-shepherd', kind: 'human', status: 'active' },
              { id: 'conn-verifier', kind: 'service', status: 'active' },
            ],
            onSaveExecution: vi.fn(),
          }}
        />
      </QueryClientProvider>,
    );

    const assigneeCard = panel('Worker role');
    expect(within(assigneeCard).getByText('Ops Group')).toBeInTheDocument();
    expect(assigneeCard.querySelector('[data-role-part="who"]')).toBeTruthy();
    expect(assigneeCard.querySelector('[data-role-part="execution"]')).toBeNull();
    expect(assigneeCard.querySelector('[data-role-part="permission"]')).toBeTruthy();

    const shepherdCard = panel('Shepherd role');
    expect(shepherdCard.querySelector('[data-role-part="who"]')).toBeTruthy();
    expect(shepherdCard.querySelector('[data-role-part="execution"]')).toBeNull();
    expect(shepherdCard.querySelector('[data-role-part="permission"]')).toBeTruthy();

    const verifierCard = panel('Verifier role');
    const verifierWho = verifierCard.querySelector('[data-role-part="who"]')!;
    const verifierExec = verifierCard.querySelector('[data-role-part="execution"]')!;
    const verifierPerm = verifierCard.querySelector('[data-role-part="permission"]')!;
    expect(verifierWho.compareDocumentPosition(verifierExec) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(verifierExec.compareDocumentPosition(verifierPerm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(verifierCard).getByText('Auto')).toBeInTheDocument();
    expect(within(verifierCard).getByText('under a Warrant: Verify Warrant')).toBeInTheDocument();
  });

  test('renders zero extra execution capability fields when a Connector declares no options or units', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const emptyConnTask: Task = {
      ...baseTask,
      shepherdPrincipalId: 'svc-empty-p',
      roleProfiles: {
        shepherd: { serviceId: 'svc-empty', descriptorVersion: 1, options: {} },
      },
    };
    render(
      <QueryClientProvider client={qc}>
        <TaskRoleProfilesSection
          task={emptyConnTask}
          personalities={[{ id: 'p-1', name: 'Reviewer' }]}
          unified={{
            principals: [{ id: 'svc-empty-p', kind: 'service', status: 'active' }],
          }}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit Shepherd execution' }));
    const shepCard = panel('Shepherd role');
    expect(within(shepCard).queryByLabelText(/Model|Effort|personality|unit/i)).toBeNull();
    expect(within(shepCard).getByRole('radio', { name: 'Auto' })).toBeInTheDocument();
    expect(within(shepCard).getByRole('radio', { name: 'Warrant' })).toBeInTheDocument();
  });

  test('X3: displays Automation Connector badge when a role Connector is automation-marked', () => {
    const task = {
      ...baseTask,
      roleNamings: {
        implementer: {
          role: 'implementer',
          serviceId: 'svc-auto',
          serviceName: 'Nightly Runner',
          automationMarked: true,
          automationLabel: 'Automation Connector',
          basis: 'owner',
          namedByPrincipalId: '55555555-5555-4555-8555-555555555555',
          namedByHandle: 'owner',
          inheritedFrom: null,
          revertedAt: null,
        },
        verifier: {
          role: 'verifier',
          serviceId: 'svc-ver-auto',
          serviceName: 'CI Verifier',
          automationMarked: true,
          automationLabel: 'Automation Connector',
          basis: 'owner',
          namedByPrincipalId: '55555555-5555-4555-8555-555555555555',
          namedByHandle: 'owner',
          inheritedFrom: null,
          revertedAt: null,
        },
      },
      roleProfiles: {
        verifier: { serviceId: 'svc-ver-auto', descriptorVersion: 1, inputs: {}, model: 'gpt-5', effort: 'high' },
      },
    } as unknown as Task;

    renderSection(task);
    expect(within(panel('Worker role')).getByText('Automation Connector')).toBeInTheDocument();
    expect(within(panel('Verifier role')).getByText('Automation Connector')).toBeInTheDocument();
    expect(within(panel('Shepherd role')).queryByText('Automation Connector')).not.toBeInTheDocument();
  });

  test('X4: renders unitInputs summary and shows server warnings & cleared notices on save', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(json({
      success: true,
      task: baseTask,
      warnings: [{ code: 'CONNECTOR_SETTINGS_CLEARED', message: 'Cleared incompatible Shepherd unit inputs.' }],
      cleared: [{ field: 'roleProfiles.shepherd.unitInputs.traceTag' }],
    }));

    const taskWithUnitInputs = {
      ...baseTask,
      roleProfiles: {
        shepherd: baseTask.roleProfiles?.shepherd,
        verifier: {
          serviceId: 'svc-ver',
          descriptorVersion: 2,
          unitRef: 'audit-unit',
          unitInputs: { scope: 'full', strict: true },
          options: {},
        },
      },
    } as unknown as Task;

    renderSection(taskWithUnitInputs);
    expect(within(panel('Verifier role')).getByText('scope: full, strict: true')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Shepherd execution' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Shepherd execution' }));
    const notice = await within(panel('Shepherd role')).findByRole('status');
    expect(notice).toHaveTextContent('Cleared incompatible Shepherd unit inputs.');
    expect(notice).toHaveTextContent('Cleared unavailable settings: roleProfiles.shepherd.unitInputs.traceTag.');
  });

  test('RB3 (§8.3, §18 rows 16–17): supports Auto/Warrant selection, inactive named Warrant warning without Auto fallback, and §R.5 concealment', async () => {
    const W1 = '77777777-7777-4777-8777-777777777771';
    const W_REV = '88888888-8888-4888-8888-888888888882';
    vi.mocked(authenticatedFetch).mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/role-warrants')) {
        return json({
          success: true,
          taskId: TASK_ID,
          warrants: {
            implementer: [],
            shepherd: [],
            verifier: [{ id: W1, name: 'Verifier Active Warrant', status: 'active', expiresAt: null }],
          },
        });
      }
      if (init?.method === 'PATCH') {
        return json({ success: true, task: baseTask });
      }
      return json({ success: true });
    });

    const taskAuto: Task = {
      ...baseTask,
      verifierPrincipalId: 'ver-conn-p',
      rolePermissions: {
        verifier: { mode: 'auto', state: 'will ask for approval' },
      },
    } as unknown as Task;

    const { rerender } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TaskRoleProfilesSection
          task={taskAuto}
          personalities={[{ id: 'p-1', name: 'Reviewer' }]}
          unified={{
            principals: [{ id: 'ver-conn-p', kind: 'service', status: 'active' }],
          }}
        />
      </QueryClientProvider>,
    );

    const verCard = panel('Verifier role');
    fireEvent.click(within(verCard).getByRole('radio', { name: 'Warrant' }));
    const warrantSelect = await within(verCard).findByRole('button', { name: /Verifier warrant/ });
    fireEvent.click(warrantSelect);
    const warrantOpt = await screen.findByRole('option', { name: /Verifier Active Warrant/ });
    fireEvent.click(warrantOpt);

    await waitFor(() => {
      const patchCall = vi.mocked(authenticatedFetch).mock.calls.find(([, init]) => init?.method === 'PATCH');
      expect(patchCall).toBeTruthy();
      expect(JSON.parse(String(patchCall?.[1]?.body))).toEqual({
        roleProfiles: { verifier: { warrantId: W1 } },
      });
    });

    const taskRevoked: Task = {
      ...baseTask,
      verifierPrincipalId: 'ver-conn-p',
      rolePermissions: {
        verifier: {
          mode: 'warrant',
          warrant: { id: W_REV, name: 'Revoked Verifier Warrant', status: 'revoked', expiresAt: null },
        },
      },
    } as unknown as Task;

    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TaskRoleProfilesSection
          task={taskRevoked}
          personalities={[{ id: 'p-1', name: 'Reviewer' }]}
          unified={{
            principals: [{ id: 'ver-conn-p', kind: 'service', status: 'active' }],
          }}
        />
      </QueryClientProvider>,
    );
    expect(await within(verCard).findByText(/revoked — minting blocked/i)).toBeInTheDocument();
    expect(within(verCard).getByRole('radio', { name: 'Warrant' })).toBeChecked();

    vi.mocked(authenticatedFetch).mockClear();
    fireEvent.click(within(verCard).getByRole('radio', { name: 'Auto' }));
    await waitFor(() => {
      const patchCall = vi.mocked(authenticatedFetch).mock.calls.find(([, init]) => init?.method === 'PATCH');
      expect(patchCall).toBeTruthy();
      expect(JSON.parse(String(patchCall?.[1]?.body))).toEqual({
        roleProfiles: { verifier: { warrantId: null } },
      });
    });

    const taskConcealed: Task = {
      ...baseTask,
      verifierPrincipalId: 'ver-conn-p',
      rolePermissions: {
        verifier: { mode: 'warrant' },
      },
    } as unknown as Task;
    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TaskRoleProfilesSection
          task={taskConcealed}
          personalities={[{ id: 'p-1', name: 'Reviewer' }]}
          unified={{
            principals: [{ id: 'ver-conn-p', kind: 'service', status: 'active' }],
          }}
        />
      </QueryClientProvider>,
    );
    expect(within(verCard).getByText('Warrant')).toBeInTheDocument();
    expect(within(verCard).getByText('Named Warrant')).toBeInTheDocument();
    expect(within(verCard).queryByRole('radio', { name: 'Warrant' })).not.toBeInTheDocument();
  });

  test('renders Auto-Warrant under-auto-task-access summary in Auto mode', () => {
    const autoTask: Task = {
      ...baseTask,
      assignedToPrincipalId: 'impl-conn-p',
      shepherdPrincipalId: 'shep-conn-p',
      rolePermissions: {
        implementer: {
          mode: 'auto',
          state: 'under auto task access',
          warrant: {
            id: 'auto-w-1',
            name: 'Auto Worker access (task 12345678)',
            status: 'active',
            autoManaged: true,
          },
        },
        shepherd: {
          mode: 'auto',
          state: 'under auto task access',
        },
      },
    } as unknown as Task;

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TaskRoleProfilesSection
          task={autoTask}
          personalities={[{ id: 'p-1', name: 'Reviewer' }]}
          unified={{
            principals: [
              { id: 'impl-conn-p', kind: 'service', status: 'active' },
              { id: 'shep-conn-p', kind: 'service', status: 'active' },
            ],
          }}
        />
      </QueryClientProvider>,
    );

    const impCard = panel('Worker role');
    expect(within(impCard).getByText('under auto task access: Auto Worker access (task 12345678)')).toBeInTheDocument();
    expect(within(impCard).getByRole('radio', { name: 'Auto' })).toBeChecked();

    const shepCard = panel('Shepherd role');
    expect(within(shepCard).getByText('under auto task access')).toBeInTheDocument();
  });
});

// Card e8abb985 OL-2b (design v0.2 §4.4): the role block shows the server's
// per-role "Needs adjustment" block, concealed per reader (C2) and without any
// free unit-input value (C3).
describe('Needs adjustment on the role block (OL-2b)', () => {
  const SENTINEL = 'free-typed-sentinel-91c2';
  const drifted = {
    ...baseTask,
    autoStart: true,
    executionNeedsAdjustment: true,
    roleProfiles: {
      ...(baseTask.roleProfiles as Record<string, unknown>),
      verifier: { role: 'verifier', serviceId: 'svc-1', descriptorVersion: 2, unitRef: 'review', unitInputs: { ticket: SENTINEL }, options: {}, model: 'review-model', effort: 'xhigh', personalityId: 'p-1' },
    },
    needsAdjustment: {
      implementer: {
        blocksAutoRun: true,
        classes: ['CHOICE_WITHDRAWN'],
        serviceId: 'svc-1',
        currentVersion: 3,
        pinnedVersion: 2,
        items: [{ class: 'CHOICE_WITHDRAWN', address: 'model=build-model', legacyLabel: 'Build Model', heldValue: 'build-model', retiredInVersion: 3, retiredAt: '2026-12-03T09:00:00Z', effective: 'withdrawn: Build Model' }],
      },
      verifier: {
        blocksAutoRun: true,
        classes: ['CHOICE_WITHDRAWN'],
        serviceId: 'svc-1',
        currentVersion: 3,
        pinnedVersion: 2,
        items: [{ class: 'CHOICE_WITHDRAWN', address: 'unitInput:review.ticket', legacyLabel: 'Ticket', retiredInVersion: 3, retiredAt: '2026-12-03T09:00:00Z', effective: 'withdrawn: Ticket' }],
      },
    },
  } as unknown as Task;

  // OL-2c (§4.4): the line sits under the affected field; the role part keeps only
  // "Automatic runs are held"; "Needs adjustment" is said once; one Adjust button.
  const fieldNote = (role: string, field: string) =>
    within(panel(`${role} role`)).getAllByRole('note').find((n) => n.getAttribute('data-drift-field') === field);

  test('a drifted Assignee reads the withdrawn label under its Model field and the held runs once, inside its own card only', () => {
    renderSection(drifted);
    const note = fieldNote('Worker', 'model');
    expect(note).toHaveAccessibleName('Worker needs adjustment');
    expect(note).toHaveTextContent('Needs adjustment: Build Model was withdrawn in v3 (3 Dec 2026). Pick a replacement.');
    const role = within(panel('Worker role')).getByRole('group', { name: 'Worker needs adjustment' });
    expect(role).toHaveTextContent('Automatic runs are held until this is adjusted.');
    expect(role).not.toHaveTextContent('Build Model');
    expect((panel('Worker role').textContent ?? '').match(/Needs adjustment/g)).toHaveLength(1);
    expect(within(panel('Shepherd role')).queryByRole('group', { name: /needs adjustment/ })).toBeNull();
    expect(within(panel('Shepherd role')).queryByRole('note')).toBeNull();
  });

  test('one Adjust button replaces Edit; "Clear" on a withdrawn model sends model: null through PATCH /tasks/:id', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(json({ success: true, task: drifted }));
    renderSection(drifted);
    const card = panel('Worker role');
    expect(within(card).queryByRole('button', { name: 'Edit Worker execution' })).toBeNull();
    expect(within(card).getByRole('button', { name: 'Adjust Worker execution' })).toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(lastPatchBody()).toEqual({ model: null }));
    await waitFor(() => expect(within(card).getByRole('button', { name: 'Adjust Worker execution' })).toBeEnabled());
    fireEvent.click(within(card).getByRole('button', { name: 'Adjust Worker execution' }));
    expect(within(card).getByRole('button', { name: 'Save Worker execution' })).toBeInTheDocument();
  });

  test('C3: the Verifier names the withdrawn unit input by its label under Unit inputs; the free value stays out of the note', () => {
    renderSection(drifted);
    const note = fieldNote('Verifier', 'unitInputs');
    expect(note).toHaveTextContent('Needs adjustment: Ticket was withdrawn in v3 (3 Dec 2026). Pick a replacement.');
    expect(note?.textContent).not.toContain(SENTINEL);
  });

  test('C2: a reader without read on the Connector sees that the role needs adjustment and nothing of the descriptor', () => {
    const concealed = {
      ...drifted,
      needsAdjustment: { implementer: { blocksAutoRun: true, classes: ['CHOICE_WITHDRAWN'] } },
    } as unknown as Task;
    renderSection(concealed);
    const text = panel('Worker role').textContent ?? '';
    expect(fieldNote('Worker', 'connector')).toHaveTextContent('Needs adjustment: a Connector choice this role holds is no longer offered.');
    expect(within(panel('Worker role')).getByRole('group', { name: 'Worker needs adjustment' })).toHaveTextContent('Automatic runs are held until this is adjusted.');
    expect(within(panel('Worker role')).queryAllByRole('note').map((n) => n.textContent).join(' ')).not.toContain('Build Model');
    expect(text).not.toContain('withdrawn in v3');
    expect(within(panel('Worker role')).queryByRole('button', { name: 'Clear' })).toBeNull();
  });

  test('"Use the Project default" applies the Project\'s Verifier default through PATCH /tasks/:id', async () => {
    const PROJECT = '55555555-5555-4555-8555-555555555555';
    const projectVerifier = { role: 'verifier', serviceId: 'svc-1', descriptorVersion: 3, unitRef: null, options: {}, model: 'fresh-model', effort: 'high', personalityId: null };
    vi.mocked(authenticatedFetch).mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith(`/projects/${PROJECT}/default-role-profiles`)) return json({ success: true, profiles: { verifier: projectVerifier }, needsAdjustment: {} });
      if (init?.method === 'PATCH') return json({ success: true, task: drifted });
      return json({ success: true });
    });
    renderSection(drifted, PROJECT);
    const card = panel('Verifier role');
    const use = await within(card).findByRole('button', { name: 'Use the Project default' });
    fireEvent.click(use);
    await waitFor(() => {
      const body = lastPatchBody();
      expect(body.roleProfiles.verifier).toMatchObject({ model: 'fresh-model', effort: 'high' });
    });
    // The Assignee is never offered a scope default (its profile is the Task's own fields).
    expect(within(panel('Worker role')).queryByRole('button', { name: /Use the/ })).toBeNull();
  });

  test('a Project default that itself needs adjustment is not offered', async () => {
    const PROJECT = '55555555-5555-4555-8555-555555555555';
    vi.mocked(authenticatedFetch).mockImplementation(async (url: string) => {
      if (String(url).endsWith(`/projects/${PROJECT}/default-role-profiles`)) {
        return json({ success: true, profiles: { verifier: { role: 'verifier', serviceId: 'svc-1', model: 'old' } }, needsAdjustment: { verifier: { blocksAutoRun: true, classes: ['CHOICE_WITHDRAWN'] } } });
      }
      return json({ success: true });
    });
    renderSection(drifted, PROJECT);
    await waitFor(() => expect(vi.mocked(authenticatedFetch)).toHaveBeenCalledWith(expect.stringContaining(`/projects/${PROJECT}/default-role-profiles`)));
    expect(within(panel('Verifier role')).queryByRole('button', { name: /Use the/ })).toBeNull();
  });

  test('a Task with no drift block shows no notice', () => {
    renderSection();
    expect(screen.queryByRole('group', { name: /needs adjustment/ })).toBeNull();
  });

  test('renders the stale-invoker re-arm alert on Assignee role when task.invokerStale is true', () => {
    renderSection({ ...baseTask, invokerStale: true } as Task);
    const assignee = panel('Worker role');
    expect(within(assignee).getByRole('alert')).toHaveTextContent('Execution profile changed since armed — arm again');
    expect(within(panel('Shepherd role')).queryByRole('alert')).toBeNull();
    expect(within(panel('Verifier role')).queryByRole('alert')).toBeNull();
  });
});

test('Part C: role tiles keep strong outer card separation distinct from subtle inner Who/Execution/Permission dividers', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const roleCss = fs.readFileSync(path.resolve(__dirname, './RoleProfiles.css'), 'utf8');
  const detailCss = fs.readFileSync(path.resolve(__dirname, '../../pages/TaskDetailPage.css'), 'utf8');
  expect(roleCss).toMatch(/\.task-role-tile\s*\{[^}]*border:\s*1px solid var\(--border-strong\)/s);
  expect(roleCss).toMatch(/\.task-role-card\s*\{[^}]*border:\s*1px solid var\(--border-strong\)/s);
  expect(roleCss).toMatch(/\.task-role-execution\s*\{[^}]*border-top:\s*1px dashed var\(--border-subtle\)/s);
  expect(roleCss).toMatch(/\.task-role-permission\s*\{[^}]*border-top:\s*1px dashed var\(--border-subtle\)/s);
  expect(detailCss).toContain('.task-detail-page--view .task-detail-rail-group:not(.task-role-tile)');
  expect(detailCss).toMatch(/\.task-detail-page--details-expanded \.task-detail-rail-mosaic-item > \.task-role-tile\s*\{[^}]*border:\s*1px solid var\(--border-strong\)/s);
});

test('Shepherd and Verifier Warrant pickers query GET /api/warrants strictly by connectorPrincipalId on multi-Connector owners while Worker preserves account scope', async () => {
  const warrantRequests: string[] = [];
  vi.mocked(authenticatedFetch).mockImplementation(async (url: string) => {
    const str = String(url);
    if (str.includes('/api/warrants?')) {
      warrantRequests.push(str);
      return json({
        success: true,
        warrants: [{ id: 'w-role-1', name: 'Connector Warrant', status: 'active', expiresAt: null }],
      });
    }
    return json({ success: true });
  });

  const taskMultiConn: Task = {
    ...baseTask,
    ownerPrincipalId: 'conn-worker',
    shepherdPrincipalId: 'conn-shepherd',
    verifierPrincipalId: 'conn-verifier',
    rolePermissions: {
      implementer: { mode: 'auto', state: 'will ask for approval' },
      shepherd: { mode: 'auto', state: 'will ask for approval' },
      verifier: { mode: 'auto', state: 'will ask for approval' },
    },
  } as unknown as Task;

  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TaskRoleProfilesSection
        task={taskMultiConn}
        personalities={[{ id: 'p-1', name: 'Reviewer' }]}
        unified={{
          principals: [
            { id: 'conn-worker', kind: 'service', status: 'active' },
            { id: 'conn-shepherd', kind: 'service', status: 'active' },
            { id: 'conn-verifier', kind: 'service', status: 'active' },
          ],
        }}
      />
    </QueryClientProvider>,
  );

  fireEvent.click(within(panel('Shepherd role')).getByRole('radio', { name: 'Warrant' }));
  fireEvent.click(within(panel('Verifier role')).getByRole('radio', { name: 'Warrant' }));
  fireEvent.click(within(panel('Worker role')).getByRole('radio', { name: 'Warrant' }));

  await waitFor(() => expect(warrantRequests).toHaveLength(3));

  const shepUrl = warrantRequests.find((u) => u.includes('role=shepherd'))!;
  expect(shepUrl).toContain('connectorPrincipalId=conn-shepherd');
  expect(shepUrl).not.toContain('accountPrincipalId=');

  const verUrl = warrantRequests.find((u) => u.includes('role=verifier'))!;
  expect(verUrl).toContain('connectorPrincipalId=conn-verifier');
  expect(verUrl).not.toContain('accountPrincipalId=');

  const impUrl = warrantRequests.find((u) => u.includes('role=implementer'))!;
  expect(impUrl).toContain('accountPrincipalId=acct-1');
});
