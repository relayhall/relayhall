// @vitest-environment jsdom
/**
 * Bounded dynamic profile renderer (RH-P2.2). Pins: service-first flow
 * (Basic default, connectors from the registry); descriptor-driven fields
 * per declared type; secretReference renders the connector-declared NAMES
 * only (a free-text secret input must never exist — R5); per-option
 * parameters appear only once their option is set (E-17, one level);
 * an empty registry degrades to Basic with an honest message.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ExecutionProfileEditor from './ExecutionProfileEditor';
import { clearConnectorOptionCaches } from '../../hooks/useConnectorOptions';
import { connectorValues } from './connectorTreeTestUtils';
import { authenticatedFetch } from '../../utils/auth';

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(),
}));

const CONNECTOR = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  slug: 'my-runner',
  name: 'My Runner',
  currentDescriptorVersion: 3,
};

const DESCRIPTOR_VERSION = {
  version: 3,
  retiredAt: null,
  descriptor: {
    options: [
      {
        key: 'template',
        label: 'Ansible template',
        type: 'enum',
        required: true,
        values: [{ value: 'patch-fleet' }, { value: 'provision-vm' }],
        parameters: [
          { key: 'inventoryLimit', type: 'string' },
          { key: 'deployKey', type: 'secretReference', allowedReferences: ['semaphore-deploy-key'] },
        ],
      },
      { key: 'dryRun', type: 'boolean' },
    ],
  },
};

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function armFetch(services: unknown[] = [CONNECTOR]): void {
  (authenticatedFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
    if (url.includes('/descriptor')) return jsonResponse({ success: true, descriptorVersion: DESCRIPTOR_VERSION });
    return jsonResponse({ success: true, services });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  clearConnectorOptionCaches();
});

afterEach(cleanup);

describe('ExecutionProfileEditor', () => {
  it('defaults to Basic and lists published connectors from the registry', async () => {
    armFetch();
    render(<ExecutionProfileEditor value={null} onChange={() => {}} />);
    const picker = await screen.findByLabelText('Connector');
    expect(picker.getAttribute('data-value')).toBe('');
    await waitFor(() => expect(connectorValues(picker)).toContain(CONNECTOR.id));
  });

  it('an empty registry degrades to Basic with an honest message', async () => {
    armFetch([]);
    render(<ExecutionProfileEditor value={null} onChange={() => {}} />);
    await waitFor(() =>
      expect(screen.getByText(/No published Connectors are registered yet/)).toBeTruthy(),
    );
  });

  it('choosing a connector renders descriptor-driven fields with the version pinned', async () => {
    armFetch();
    render(
      <ExecutionProfileEditor
        value={{ serviceId: CONNECTOR.id, options: {} }}
        onChange={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByText(/Descriptor v3/)).toBeTruthy());
    expect(screen.getByLabelText(/Ansible template/)).toBeTruthy();
    expect(screen.getByLabelText('dryRun')).toBeTruthy();
  });

  it('per-option parameters appear only once their option is set, and secretReference offers NAMES only', async () => {
    armFetch();
    const { rerender } = render(
      <ExecutionProfileEditor value={{ serviceId: CONNECTOR.id, options: {} }} onChange={() => {}} />,
    );
    await waitFor(() => expect(screen.getByText(/Descriptor v3/)).toBeTruthy());
    expect(screen.queryByLabelText('deployKey')).toBeNull();

    rerender(
      <ExecutionProfileEditor
        value={{ serviceId: CONNECTOR.id, options: { template: 'patch-fleet' } }}
        onChange={() => {}}
      />,
    );
    const secretSelect = await screen.findByLabelText('deployKey');
    // R5: a SELECT over declared reference names — never a free-text input.
    expect((secretSelect as HTMLElement).tagName).toBe('SELECT');
    expect(screen.getByText('semaphore-deploy-key')).toBeTruthy();
  });

  it('pins the descriptor version without auto-writing declared defaults (v3.8 §4.1)', async () => {
    armFetch();
    const onChange = vi.fn();
    render(
      <ExecutionProfileEditor value={{ serviceId: CONNECTOR.id, options: {} }} onChange={onChange} />,
    );
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    // The effect pins the version without copying any defaults into options.
    expect(onChange).toHaveBeenCalledWith({
      serviceId: CONNECTOR.id,
      descriptorVersion: 3,
      options: {},
    });
  });

  it('shows Connector default as a suggestion only and never auto-writes it into options (v3.8 §4.1)', async () => {
    (authenticatedFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url.includes('/descriptor')) {
        return jsonResponse({
          success: true,
          descriptorVersion: {
            version: 7,
            retiredAt: null,
            descriptor: {
              options: [
                { key: 'workflow', type: 'enum', required: true, default: 'daily', values: [{ value: 'daily', label: 'Daily run' }, { value: 'weekly', label: 'Weekly run' }] },
                { key: 'retries', type: 'number', default: 42 },
              ],
            },
          },
        });
      }
      return jsonResponse({ success: true, services: [CONNECTOR] });
    });
    const onChange = vi.fn();
    render(
      <ExecutionProfileEditor value={{ serviceId: CONNECTOR.id, options: {} }} onChange={onChange} />,
    );
    expect(await screen.findByText('Connector default: Daily run')).toBeTruthy();
    expect(screen.getByText('Connector default: 42')).toBeTruthy();
    expect((screen.getByRole('combobox', { name: /workflow/i }) as HTMLSelectElement).value).toBe('');
    expect(screen.getByRole('spinbutton', { name: /retries/i }).getAttribute('placeholder')).toBe('Connector default: 42');
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({
        serviceId: CONNECTOR.id,
        descriptorVersion: 7,
        options: {},
      }),
    );
    expect(onChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ options: expect.objectContaining({ workflow: 'daily' }) }),
    );
    expect(onChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ options: expect.objectContaining({ retries: 42 }) }),
    );
  });

  it('setting an enum option reports the change with the descriptor version pinned', async () => {
    armFetch();
    const onChange = vi.fn();
    render(
      <ExecutionProfileEditor value={{ serviceId: CONNECTOR.id, options: {} }} onChange={onChange} />,
    );
    const select = await screen.findByLabelText(/Ansible template/);
    await userEvent.selectOptions(select, 'patch-fleet');
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceId: CONNECTOR.id,
        descriptorVersion: 3,
        options: { template: 'patch-fleet' },
      }),
    );
  });

  it('X4 §3.5/§3.6/§6.2: filters units by role, cascades availableWhen, clears unitInputs on unit switch, and shows personality ignored note', async () => {
    (authenticatedFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url.includes('/descriptor')) {
        return jsonResponse({
          success: true,
          descriptorVersion: {
            version: 5,
            retiredAt: null,
            descriptor: {
              personality: 'ignored',
              options: [
                {
                  key: 'mode',
                  label: 'Mode',
                  type: 'enum',
                  values: [
                    { value: 'fast', label: 'Fast' },
                    { value: 'deep', label: 'Deep' },
                  ],
                },
              ],
              units: [
                {
                  unitRef: 'impl-only',
                  title: 'Implementer Build',
                  kind: 'workflow',
                  inputs: [
                    { key: 'repo', label: 'Repository', type: 'string', required: true },
                    {
                      key: 'traceTag',
                      label: 'Trace Tag',
                      type: 'string',
                      availableWhen: [{ setting: 'mode', in: ['deep'] }],
                    },
                  ],
                },
                {
                  unitRef: 'verify-all',
                  title: 'Verifier Audit',
                  kind: 'workflow',
                  roles: ['verifier', 'implementer'],
                  inputs: [{ key: 'strict', label: 'Strict check', type: 'boolean' }],
                },
              ],
            },
          },
        });
      }
      return jsonResponse({ success: true, services: [CONNECTOR] });
    });

    const onChange = vi.fn();
    const { rerender } = render(
      <ExecutionProfileEditor
        role="verifier"
        unitLabel="Verifier unit"
        value={{ serviceId: CONNECTOR.id, options: {} }}
        onChange={onChange}
      />,
    );

    expect(await screen.findByText('This Connector ignores Personality.')).toBeTruthy();
    const verifierUnitSelect = screen.getByLabelText('Verifier unit') as HTMLSelectElement;
    expect(Array.from(verifierUnitSelect.options).map((o) => o.textContent)).toEqual([
      '(Connector default)',
      'Verifier Audit',
    ]);

    onChange.mockClear();
    rerender(
      <ExecutionProfileEditor
        role="implementer"
        unitLabel="Assignee unit"
        value={{
          serviceId: CONNECTOR.id,
          descriptorVersion: 5,
          unitRef: 'impl-only',
          unitInputs: { repo: 'nim/relayhall', traceTag: 't-1' },
          options: { mode: 'deep' },
        }}
        onChange={onChange}
      />,
    );
    expect(screen.getByLabelText('Trace Tag')).toBeTruthy();

    // Changing option mode -> fast prunes Trace Tag from unitInputs
    await userEvent.selectOptions(screen.getByLabelText('Mode'), 'fast');
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        options: { mode: 'fast' },
        unitRef: 'impl-only',
        unitInputs: { repo: 'nim/relayhall' },
      }),
    );

    // Switching unit clears previous unitInputs completely
    onChange.mockClear();
    await userEvent.selectOptions(screen.getByLabelText('Assignee unit'), 'verify-all');
    const lastCall = onChange.mock.calls.at(-1)?.[0];
    expect(lastCall.unitRef).toBe('verify-all');
    expect(lastCall.unitInputs).toBeUndefined();
  });
});
