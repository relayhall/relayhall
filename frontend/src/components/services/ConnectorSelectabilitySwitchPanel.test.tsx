/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

const fetchMock = vi.fn();

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

vi.mock('../access/StepUpDialog', () => ({
  StepUpDialog: ({ action, targetId, onToken, onCancel }: {
    action: string;
    targetId: string;
    onToken: (token: string) => void;
    onCancel: () => void;
  }) => (
    <div data-testid="switch-stepup-dialog" data-action={action} data-target={targetId}>
      <button type="button" onClick={() => onToken('su_enforce_tok_1')}>Confirm step-up</button>
      <button type="button" onClick={onCancel}>Cancel step-up</button>
    </div>
  ),
}));

import { ConnectorSelectabilitySwitchPanel } from './ConnectorSelectabilitySwitchPanel';

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
});

describe('ConnectorSelectabilitySwitchPanel (SD-C3)', () => {
  test('shows admin preflight items and turns enforcement ON after step-up', async () => {
    let enforcedNow = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/services/selectability/settings' && (!init || !init.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ success: true, connectorSelectabilityEnforced: enforcedNow }), { status: 200 });
      }
      if (url === '/api/services/selectability/settings/preflight') {
        return new Response(JSON.stringify({
          success: true,
          connectorSelectabilityEnforced: enforcedNow,
          counts: {
            postClearingDefaultCount: 1,
            passingDefaultCount: 0,
            failingDefaultCount: enforcedNow ? 0 : 1,
            postClearingTaskNamingCount: 2,
            passingTaskNamingCount: 1,
            failingTaskNamingCount: enforcedNow ? 0 : 1,
            legacyOpenTaskNamingCount: enforcedNow ? 0 : 1,
            tasksWithoutEffectiveOwnerCount: 1,
            tasksWithEmptyVerifierCount: 1,
          },
          postClearingDefaults: enforcedNow ? [] : [{
            targetType: 'project',
            targetId: 'proj-1',
            targetName: 'Alpha',
            projectId: 'proj-1',
            role: 'verifier',
            serviceId: 'svc-1',
            serviceSlug: 'bob-conn',
            serviceName: 'Bob Connector',
            ownerPrincipalId: 'alice',
            namedByPrincipalId: 'alice',
            currentBasis: 'legacy',
            wouldPass: false,
            wouldBasis: null,
            reason: 'personal_not_owned',
          }],
          postClearingTaskNamings: enforcedNow ? [] : [{
            taskId: 'task-1',
            taskTitle: 'Failing naming task',
            taskStatus: 'todo',
            projectId: 'proj-1',
            role: 'shepherd',
            serviceId: 'svc-1',
            serviceSlug: 'bob-conn',
            serviceName: 'Bob Connector',
            effectiveOwnerId: 'alice',
            namedByPrincipalId: 'carol',
            currentBasis: 'legacy',
            wouldPass: false,
            wouldBasis: null,
            reason: 'personal_not_owned',
          }],
          tasksWithoutEffectiveOwner: [{ id: 'task-ownerless', title: 'Ownerless Task', status: 'todo', projectId: null }],
          tasksWithEmptyVerifier: [{ id: 'task-empty-ver', title: 'Unassigned Verifier Task', status: 'todo', projectId: 'proj-1', effectiveOwnerId: 'alice' }],
        }), { status: 200 });
      }
      if (url === '/api/services/selectability/settings' && init?.method === 'PUT') {
        enforcedNow = true;
        return new Response(JSON.stringify({
          success: true,
          connectorSelectabilityEnforced: true,
          defaultsCleared: [{ targetType: 'project', targetId: 'proj-1', role: 'verifier' }],
          tasksCleared: [{ taskId: 'task-1', role: 'shepherd' }],
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    render(<ConnectorSelectabilitySwitchPanel />);

    expect(await screen.findByText('Enforcement: OFF')).toBeInTheDocument();
    // Preflight lists start collapsed by default (7ffadbb8)
    expect(screen.queryByText(/Failing naming task/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Ownerless Task/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Unassigned Verifier Task/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Open Task namings that will clear at switch-on/i }));
    fireEvent.click(screen.getByRole('button', { name: /Open Tasks with no effective owner/i }));
    fireEvent.click(screen.getByRole('button', { name: /Open Tasks with empty Verifier/i }));

    expect(screen.getByText(/Failing naming task/)).toBeInTheDocument();
    expect(screen.getByText(/Ownerless Task/)).toBeInTheDocument();
    expect(screen.getByText(/Unassigned Verifier Task/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Enable Connector selectability enforcement' }));
    const dialog = screen.getByTestId('switch-stepup-dialog');
    expect(dialog).toHaveAttribute('data-action', 'service.selectability.enforce');
    expect(dialog).toHaveAttribute('data-target', 'connector-selectability-settings');

    fireEvent.click(screen.getByRole('button', { name: 'Confirm step-up' }));

    await waitFor(() => {
      expect(screen.getByText('Enforcement: ON')).toBeInTheDocument();
    });
    expect(screen.getByRole('status')).toHaveTextContent('cleared 1 failing Task naming(s) and 1 failing default(s)');
    const putCall = fetchMock.mock.calls.find(
      ([u, opts]) => u === '/api/services/selectability/settings' && (opts as RequestInit | undefined)?.method === 'PUT',
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse(String((putCall![1] as RequestInit).body))).toEqual({
      connectorSelectabilityEnforced: true,
      stepUpToken: 'su_enforce_tok_1',
    });
  });

  test('conceals admin preflight and switch button when preflight returns 403', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/services/selectability/settings') {
        return new Response(JSON.stringify({ success: true, connectorSelectabilityEnforced: false }), { status: 200 });
      }
      if (url === '/api/services/selectability/settings/preflight') {
        return new Response(JSON.stringify({ success: false, code: 'CONNECTOR_ADMIN_SESSION_REQUIRED' }), { status: 403 });
      }
      return new Response('{}', { status: 404 });
    });

    render(<ConnectorSelectabilitySwitchPanel />);

    expect(await screen.findByText('Enforcement: OFF')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Enable Connector selectability enforcement' })).not.toBeInTheDocument();
  });

  test('supports search, role filter, 20-per-page pagination, and HelpTip dialog in preflight lists', async () => {
    const manyTasks = Array.from({ length: 25 }, (_, i) => ({
      taskId: `task-${i + 1}`,
      taskTitle: `Sample Task ${String(i + 1).padStart(2, '0')}`,
      role: i === 24 ? 'verifier' : 'shepherd',
      serviceId: `svc-${i + 1}`,
      serviceSlug: `conn-${i + 1}`,
      wouldPass: false,
      reason: i === 24 ? 'disabled_for_verifier' : 'not_selectable_for_role',
    }));

    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/services/selectability/settings') {
        return new Response(JSON.stringify({ success: true, connectorSelectabilityEnforced: false }), { status: 200 });
      }
      if (url === '/api/services/selectability/settings/preflight') {
        return new Response(JSON.stringify({
          success: true,
          connectorSelectabilityEnforced: false,
          counts: {
            postClearingDefaultCount: 0,
            passingDefaultCount: 0,
            failingDefaultCount: 0,
            postClearingTaskNamingCount: 25,
            passingTaskNamingCount: 0,
            failingTaskNamingCount: 25,
            tasksWithoutEffectiveOwnerCount: 0,
            tasksWithEmptyVerifierCount: 0,
          },
          postClearingDefaults: [],
          postClearingTaskNamings: manyTasks,
          tasksWithoutEffectiveOwner: [],
          tasksWithEmptyVerifier: [],
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    render(<ConnectorSelectabilitySwitchPanel />);
    const toggle = await screen.findByRole('button', { name: /Open Task namings that will clear at switch-on/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/Sample Task 01/)).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(screen.getByText('Showing 1\u201320 of 25')).toBeInTheDocument();
    expect(screen.getByText(/Sample Task 01/)).toBeInTheDocument();
    expect(screen.queryByText(/Sample Task 25/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Showing 21\u201325 of 25')).toBeInTheDocument();
    expect(screen.getByText(/Sample Task 25/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Filter Open Task namings that will clear at switch-on by role'), {
      target: { value: 'verifier' },
    });
    expect(screen.getByText(/Sample Task 25/)).toBeInTheDocument();
    expect(screen.queryByText(/Sample Task 21/)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Filter Open Task namings that will clear at switch-on'), {
      target: { value: 'nonexistent' },
    });
    expect(screen.getByText('No matching items.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Help: Connector selectability enforcement' }));
    expect(await screen.findByRole('dialog', { name: 'Connector selectability enforcement' })).toBeInTheDocument();
  });
});
