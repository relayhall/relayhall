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
  useConnectors: () => ({ connectors: [{ id: 'svc-1', slug: 'review', name: 'Review Connector', currentDescriptorVersion: 2 }], loading: false, error: null }),
  useConnectorDescriptor: () => ({ descriptor: { version: 2, retired: false, options: [] }, loading: false, error: null }),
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
    shepherd: { role: 'shepherd', serviceId: null, model: 'watch-model', effort: 'low', personalityId: null },
    verifier: { role: 'verifier', serviceId: 'svc-1', descriptorVersion: 2, unitRef: null, options: {}, model: 'review-model', effort: 'xhigh', personalityId: 'p-1' },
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
    expect(within(panel('Assignee role')).getByText('Review Connector · v2')).toBeInTheDocument();
    expect(within(panel('Assignee role')).getByText('build')).toBeInTheDocument();
    expect(within(panel('Shepherd role')).getByText('watch-model')).toBeInTheDocument();
    expect(within(panel('Shepherd role')).getAllByText('None')).toHaveLength(2);
    expect(within(panel('Verifier role')).getByText('xhigh')).toBeInTheDocument();
    expect(within(panel('Verifier role')).getByText('Reviewer')).toBeInTheDocument();
  });

  test('a Verifier save sends the whole profile as roleProfiles.verifier on PATCH /tasks/:id', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(json({ success: true, task: baseTask }));
    renderSection();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Verifier execution' }));
    fireEvent.change(screen.getByLabelText('Verifier effort'), { target: { value: 'max' } });
    fireEvent.change(screen.getByLabelText('Verifier model'), { target: { value: '  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Verifier execution' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save Verifier execution' })).not.toBeInTheDocument());
    expect(lastPatchBody()).toEqual({
      roleProfiles: {
        verifier: {
          serviceId: 'svc-1', descriptorVersion: 2, options: {}, unitRef: null,
          model: null, effort: 'max', personalityId: 'p-1',
        },
      },
    });
  });

  test('the Assignee panel sends only the changed Task fields and never a Connector', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(json({ success: true, task: baseTask }));
    renderSection();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Assignee execution' }));
    expect(screen.queryByLabelText('Assignee Connector')).not.toBeInTheDocument();
    expect(screen.getByText(/change it under Execution/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Assignee effort'), { target: { value: 'xhigh' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Assignee execution' }));
    await waitFor(() => expect(vi.mocked(authenticatedFetch)).toHaveBeenCalled());
    const body = lastPatchBody();
    expect(body).toEqual({ thinking: 'xhigh' });
    expect(JSON.stringify(body)).not.toMatch(/serviceId|executionProfile|roleProfiles/);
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
    expect(screen.getByRole('button', { name: 'Edit Assignee execution' })).toBeInTheDocument();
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
    fireEvent.click(screen.getByRole('button', { name: 'Edit Assignee execution' }));
    expect(screen.queryByLabelText('Assignee personality')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Assignee model'), { target: { value: 'bigger-model' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Assignee execution' }));
    const alert = await within(panel('Assignee role')).findByRole('alert');
    expect(lastPatchBody()).toEqual({ model: 'bigger-model' });
    expect(alert).toHaveTextContent('Shepherd may not do that (TASK_ROLE_REQUIRED)');
  });

  test('v3.8 §8.1/§5.2/§5.3: orders Who -> Execution -> Permission cleanly per holder kind', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const roleTask: Task = {
      ...baseTask,
      assigneePrincipalId: null,
      ownerPrincipalId: null,
      intendedAssigneePrincipalId: null,
      executionProfile: undefined,
      shepherdPrincipalId: 'human-shepherd',
      verifierPrincipalId: 'conn-verifier',
      roleProfiles: {
        shepherd: { model: 'kept-model', effort: 'high' },
        verifier: { serviceId: 'svc-1', descriptorVersion: 2, options: {}, model: 'v-model', effort: 'max' },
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
            assigneeIdentity: <span>Anyone who may take it</span>,
            shepherdIdentity: <span>Alice (Person)</span>,
            verifierIdentity: <span>Verifying Connector</span>,
            principals: [
              { id: 'human-shepherd', kind: 'human', status: 'active' },
              { id: 'conn-verifier', kind: 'service', status: 'active' },
            ],
            onSaveExecution: vi.fn(),
          }}
        />
      </QueryClientProvider>,
    );

    const assigneeCard = panel('Assignee role');
    expect(within(assigneeCard).getByText('Anyone who may take it')).toBeInTheDocument();
    expect(assigneeCard.querySelector('[data-role-part="who"]')).toBeTruthy();
    expect(assigneeCard.querySelector('[data-role-part="execution"]')).toBeTruthy();
    expect(assigneeCard.querySelector('[data-role-part="permission"]')).toBeNull();

    const shepherdCard = panel('Shepherd role');
    const shepherdExec = shepherdCard.querySelector('[data-role-part="execution"]')!;
    expect(shepherdExec).toHaveClass('task-role-execution--held');
    expect(within(shepherdCard).getByText('kept-model')).toBeInTheDocument();
    expect(within(shepherdCard).getByText(/Kept unused while a Person holds this role/)).toBeInTheDocument();
    expect(shepherdCard.querySelector('[data-role-part="permission"]')).toBeNull();

    const verifierCard = panel('Verifier role');
    const verifierWho = verifierCard.querySelector('[data-role-part="who"]')!;
    const verifierExec = verifierCard.querySelector('[data-role-part="execution"]')!;
    const verifierPerm = verifierCard.querySelector('[data-role-part="permission"]')!;
    expect(verifierWho.compareDocumentPosition(verifierExec) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(verifierExec.compareDocumentPosition(verifierPerm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(verifierCard).getByText('Auto')).toBeInTheDocument();
    expect(within(verifierCard).getByText('under a Warrant: Verify Warrant')).toBeInTheDocument();
  });

  test('v3.8 §5.3: editing a Person-held role disables model/effort and preserves kept values on save', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(json({ success: true, task: baseTask }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const roleTask: Task = {
      ...baseTask,
      shepherdPrincipalId: 'human-shepherd',
      roleProfiles: {
        shepherd: { model: 'kept-model', effort: 'xhigh', personalityId: 'p-1' },
      },
    };
    render(
      <QueryClientProvider client={qc}>
        <TaskRoleProfilesSection
          task={roleTask}
          personalities={[{ id: 'p-1', name: 'Reviewer' }]}
          unified={{
            shepherdIdentity: <span>Alice</span>,
            principals: [{ id: 'human-shepherd', kind: 'human', status: 'active' }],
            onSaveExecution: vi.fn(),
          }}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit Shepherd execution' }));
    const modelInput = screen.getByLabelText('Shepherd model') as HTMLInputElement;
    const effortSelect = screen.getByLabelText('Shepherd effort') as HTMLSelectElement;
    expect(modelInput).toBeDisabled();
    expect(effortSelect).toBeDisabled();
    expect(modelInput.value).toBe('kept-model');
    expect(effortSelect.value).toBe('xhigh');
    fireEvent.click(screen.getByRole('button', { name: 'Save Shepherd execution' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save Shepherd execution' })).not.toBeInTheDocument());
    expect(lastPatchBody()).toEqual({
      roleProfiles: {
        shepherd: {
          serviceId: null,
          model: 'kept-model',
          effort: 'xhigh',
          personalityId: 'p-1',
        },
      },
    });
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
    expect(within(panel('Assignee role')).getByText('Automation Connector')).toBeInTheDocument();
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
    const warrantSelect = await within(verCard).findByLabelText('Verifier warrant');
    fireEvent.change(warrantSelect, { target: { value: W1 } });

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
    const note = fieldNote('Assignee', 'model');
    expect(note).toHaveAccessibleName('Assignee needs adjustment');
    expect(note).toHaveTextContent('Needs adjustment: Build Model was withdrawn in v3 (3 Dec 2026). Pick a replacement.');
    const role = within(panel('Assignee role')).getByRole('group', { name: 'Assignee needs adjustment' });
    expect(role).toHaveTextContent('Automatic runs are held until this is adjusted.');
    expect(role).not.toHaveTextContent('Build Model');
    expect((panel('Assignee role').textContent ?? '').match(/Needs adjustment/g)).toHaveLength(1);
    expect(within(panel('Shepherd role')).queryByRole('group', { name: /needs adjustment/ })).toBeNull();
    expect(within(panel('Shepherd role')).queryByRole('note')).toBeNull();
  });

  test('one Adjust button replaces Edit; "Clear" on a withdrawn model sends model: null through PATCH /tasks/:id', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(json({ success: true, task: drifted }));
    renderSection(drifted);
    const card = panel('Assignee role');
    expect(within(card).queryByRole('button', { name: 'Edit Assignee execution' })).toBeNull();
    expect(within(card).getAllByRole('button', { name: /Assignee execution/ })).toHaveLength(1);
    fireEvent.click(within(card).getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(lastPatchBody()).toEqual({ model: null }));
    await waitFor(() => expect(within(card).getByRole('button', { name: 'Adjust Assignee execution' })).toBeEnabled());
    fireEvent.click(within(card).getByRole('button', { name: 'Adjust Assignee execution' }));
    expect(within(card).getByRole('button', { name: 'Save Assignee execution' })).toBeInTheDocument();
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
    const text = panel('Assignee role').textContent ?? '';
    expect(fieldNote('Assignee', 'connector')).toHaveTextContent('Needs adjustment: a Connector choice this role holds is no longer offered.');
    expect(within(panel('Assignee role')).getByRole('group', { name: 'Assignee needs adjustment' })).toHaveTextContent('Automatic runs are held until this is adjusted.');
    expect(within(panel('Assignee role')).queryAllByRole('note').map((n) => n.textContent).join(' ')).not.toContain('Build Model');
    expect(text).not.toContain('withdrawn in v3');
    expect(within(panel('Assignee role')).queryByRole('button', { name: 'Clear' })).toBeNull();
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
    expect(within(panel('Assignee role')).queryByRole('button', { name: /Use the/ })).toBeNull();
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
    const assignee = panel('Assignee role');
    expect(within(assignee).getByRole('alert')).toHaveTextContent('Execution profile changed since armed — arm again');
    expect(within(panel('Shepherd role')).queryByRole('alert')).toBeNull();
    expect(within(panel('Verifier role')).queryByRole('alert')).toBeNull();
  });
});
