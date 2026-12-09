// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConnectAgentWizard } from './ConnectAgentWizard';

const fetchMock = vi.fn();
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

const ok = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload });

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
});

describe('4.4 ConnectAgentWizard Step 2 Device name & OS hostname opt-out', () => {
  it('submits custom deviceName and shareOsHostname=false when entered on Step 2', async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: unknown, init?: { method?: string }) => {
      const url = String(input);
      if (url.endsWith('/principals/me')) {
        return ok({ scopes: ['tasks:read', 'tasks:write'], delegableScopes: ['tasks:read', 'tasks:write'] });
      }
      if (url.includes('/connectors/client/status')) {
        return ok({ configured: false, platforms: [] });
      }
      if (url.includes('/connectors/pairing/policy')) {
        return ok({ policy: { confirmNewDevice: false } });
      }
      if (url.endsWith('/services') && init?.method === 'POST') {
        return ok({
          success: true,
          service: { id: 'svc-1', principalId: 'conn-1' },
          onboarding: { boardEndpoint: 'https://board.example/api', bootstrapLine: 'line', mcpConfig: {}, cliEnv: [] },
        });
      }
      return ok({});
    });

    render(<ConnectAgentWizard onClose={vi.fn()} />);
    await user.click(screen.getByRole('radio', { name: /Claude Code/i }));
    await user.click(await screen.findByRole('button', { name: /^Next$/i, hidden: false }));

    await user.type(screen.getByLabelText(/^Name$/i), 'My Claude Agent');
    await user.type(screen.getByLabelText(/Device name \(optional\)/i), 'Studio Mac');
    await user.click(screen.getByLabelText(/Allow connector to report OS hostname automatically/i));
    await user.click(screen.getByRole('button', { name: /Create connection/i }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([u, i]) => String(u).endsWith('/services') && (i as RequestInit | undefined)?.method === 'POST',
      );
      expect(postCall).toBeTruthy();
      const body = JSON.parse(String((postCall![1] as RequestInit).body));
      expect(body.deviceName).toBe('Studio Mac');
      expect(body.shareOsHostname).toBe(false);
    });
  });
});
