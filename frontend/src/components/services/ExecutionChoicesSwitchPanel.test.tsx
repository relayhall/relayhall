/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

const fetchMock = vi.fn();
const mockUseMyPrincipal = vi.fn();

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => mockUseMyPrincipal(),
}));

vi.mock('../access/StepUpDialog', () => ({
  StepUpDialog: ({ action, targetId, onToken, onCancel }: {
    action: string;
    targetId: string;
    onToken: (token: string) => void;
    onCancel: () => void;
  }) => (
    <div data-testid="exec-choices-stepup-dialog" data-action={action} data-target={targetId}>
      <button type="button" onClick={() => onToken('su_exec_choices_1')}>Confirm step-up</button>
      <button type="button" onClick={onCancel}>Cancel step-up</button>
    </div>
  ),
}));

import { ExecutionChoicesSwitchPanel } from './ExecutionChoicesSwitchPanel';

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  mockUseMyPrincipal.mockReset();
});

describe('ExecutionChoicesSwitchPanel (X3 Q10a)', () => {
  test('defaults to OFF and lets an admin toggle ON and OFF with step-up confirmation', async () => {
    let enforced = false;
    const putBodies: Array<Record<string, unknown>> = [];
    mockUseMyPrincipal.mockReturnValue({
      me: { id: 'admin-1', role: 'admin', kind: 'human' },
      scopes: ['root'],
    });

    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/services/execution-choices/settings' && (!init || !init.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          success: true,
          executionChoicesEnforced: enforced,
          updatedAt: '2026-12-04T12:00:00.000Z',
          updatedByPrincipalId: 'admin-1',
        }), { status: 200 });
      }
      if (url === '/api/services/execution-choices/settings' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body || '{}'));
        putBodies.push(body);
        enforced = Boolean(body.executionChoicesEnforced);
        return new Response(JSON.stringify({
          success: true,
          executionChoicesEnforced: enforced,
          updatedAt: '2026-12-04T12:05:00.000Z',
          updatedByPrincipalId: 'admin-1',
        }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    render(<ExecutionChoicesSwitchPanel />);
    expect(await screen.findByText('Enforcement: OFF')).toBeInTheDocument();
    expect(screen.getByText(/Last changed by you/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Enable execution choices enforcement' }));
    const dialog = await screen.findByTestId('exec-choices-stepup-dialog');
    expect(dialog).toHaveAttribute('data-action', 'service.execution_choices.enforce');
    expect(dialog).toHaveAttribute('data-target', 'execution-choices-settings');

    fireEvent.click(screen.getByRole('button', { name: 'Confirm step-up' }));
    await waitFor(() => expect(screen.getByText('Enforcement: ON')).toBeInTheDocument());
    expect(putBodies[0]).toEqual({ executionChoicesEnforced: true, stepUpToken: 'su_exec_choices_1' });

    fireEvent.click(screen.getByRole('button', { name: 'Disable execution choices enforcement' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm step-up' }));
    await waitFor(() => expect(screen.getByText('Enforcement: OFF')).toBeInTheDocument());
    expect(putBodies[1]).toEqual({ executionChoicesEnforced: false, stepUpToken: 'su_exec_choices_1' });
  });

  test('non-admin sees read-only status without toggle buttons', async () => {
    mockUseMyPrincipal.mockReturnValue({
      me: { id: 'member-1', role: 'member', kind: 'human' },
      scopes: ['tasks:read'],
    });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      success: true,
      executionChoicesEnforced: false,
      updatedAt: null,
      updatedByPrincipalId: null,
    }), { status: 200 }));

    render(<ExecutionChoicesSwitchPanel />);
    expect(await screen.findByText('Enforcement: OFF')).toBeInTheDocument();
    expect(screen.getByText(/Administrator login session required/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /(?:enable|disable) execution choices enforcement/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Q10a|v3\.8/i)).not.toBeInTheDocument();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Refresh preflight' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Execution choices preflight summary')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Help: Execution choices enforcement' }));
    expect(await screen.findByRole('dialog', { name: 'Execution choices enforcement' })).toBeInTheDocument();
  });

  test('renders admin preflight summary, expandable disclosures, and refreshes cleanly (E1543)', async () => {
    let preflightCalls = 0;
    mockUseMyPrincipal.mockReturnValue({
      me: { id: 'admin-1', role: 'admin', kind: 'human' },
      scopes: ['root'],
    });

    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/services/execution-choices/settings' && (!init || !init.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          success: true,
          executionChoicesEnforced: false,
          updatedAt: null,
          updatedByPrincipalId: null,
        }), { status: 200 });
      }
      if (url === '/api/services/execution-choices/settings/preflight') {
        preflightCalls += 1;
        return new Response(JSON.stringify({
          success: true,
          executionChoicesEnforced: false,
          windowDays: 30,
          counts: {
            wouldRefuseAuditCount: preflightCalls,
            wouldRefuseByReason: { AGENT_UNIT_INPUT_REQUEST_REQUIRED: preflightCalls },
            affectedOpenTaskCount: 1,
            affectedDefaultCount: 1,
            affectedBlueprintCount: 1,
            totalAffectedHolders: 3,
          },
          recentWouldRefuseSamples: [{
            id: 'aud-1',
            occurredAt: '2026-12-09T10:00:00.000Z',
            resourceType: 'task',
            resourceId: 'task-99',
            reason: 'AGENT_UNIT_INPUT_REQUEST_REQUIRED',
            role: 'implementer',
            field: 'unitInputs.token',
            serviceId: 'svc-1',
          }],
          affectedOpenTasks: [{
            targetType: 'task',
            targetId: 'task-99',
            targetTitle: 'Legacy Flag Task',
            targetStatus: 'todo',
            taskKey: null,
            role: 'implementer',
            serviceId: 'svc-1',
            serviceSlug: 'legacy-conn',
            serviceName: 'Legacy Connector',
            classes: ['NEVER_OFFERED'],
            findings: [{ class: 'NEVER_OFFERED', address: 'model=gpt-old', legacyLabel: 'GPT Old', field: 'model' }],
          }],
          affectedDefaults: [{
            targetType: 'project_default',
            targetId: 'proj-1',
            targetTitle: 'Alpha Project',
            targetStatus: 'active',
            taskKey: null,
            role: 'shepherd',
            serviceId: 'svc-1',
            serviceSlug: 'legacy-conn',
            serviceName: 'Legacy Connector',
            classes: ['NEVER_OFFERED'],
            findings: [{ class: 'NEVER_OFFERED', address: 'effort=max', legacyLabel: 'Max', field: 'effort' }],
          }],
          affectedBlueprints: [{
            targetType: 'blueprint',
            targetId: 'bp-1',
            targetTitle: 'deploy-app v2',
            targetStatus: 'published',
            taskKey: 'implement',
            role: 'implementer',
            serviceId: 'svc-1',
            serviceSlug: 'legacy-conn',
            serviceName: 'Legacy Connector',
            classes: ['NEVER_OFFERED'],
            findings: [{ class: 'NEVER_OFFERED', address: 'model=gpt-old', legacyLabel: 'GPT Old', field: null }],
          }],
        }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    render(<ExecutionChoicesSwitchPanel />);

    expect(await screen.findByLabelText('Execution choices preflight summary')).toBeInTheDocument();
    expect(screen.getByText(/1 \(AGENT_UNIT_INPUT_REQUEST_REQUIRED: 1\)/)).toBeInTheDocument();
    expect(screen.queryByText(/Legacy Flag Task/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Recent would-refuse audit events/i }));
    fireEvent.click(screen.getByRole('button', { name: /Open Tasks with unoffered execution choices/i }));
    fireEvent.click(screen.getByRole('button', { name: /Project & Phase defaults with unoffered choices/i }));
    fireEvent.click(screen.getByRole('button', { name: /Published Blueprints with unoffered choices/i }));

    expect(screen.getByText(/unitInputs\.token/)).toBeInTheDocument();
    expect(screen.getByText(/Legacy Flag Task · implementer/)).toBeInTheDocument();
    expect(screen.getByText(/Project Alpha Project · shepherd/)).toBeInTheDocument();
    expect(screen.getByText(/deploy-app v2 \(implement\) · implementer/)).toBeInTheDocument();
    expect(screen.queryByText(/Q10a|v3\.8/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh preflight' }));
    await waitFor(() => {
      expect(screen.getByText(/2 \(AGENT_UNIT_INPUT_REQUEST_REQUIRED: 2\)/)).toBeInTheDocument();
    });
  });
});
