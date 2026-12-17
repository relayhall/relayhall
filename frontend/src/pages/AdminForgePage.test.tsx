// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminForgePage } from './AdminForgePage';

const mockFetch = vi.fn();

vi.mock('../utils/auth', () => ({
  auth: { getToken: () => 'tok', clearToken: () => {}, isAuthenticated: () => true },
  authenticatedFetch: (...args: unknown[]) => mockFetch(...args),
}));

const SOURCE_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const TASK_ID = '44444444-4444-4444-8444-444444444444';

function jsonRes(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe('AdminForgePage Security Alert Intake', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('defaults minSeverity to high and webhooks off, enforces read-only attestation, and clears secret inputs on create', async () => {
    const sources: Array<Record<string, unknown>> = [];
    const alerts: Array<Record<string, unknown>> = [];

    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/knowledge-repositories/forge-hosts')) return jsonRes({ forgeHosts: [] });
      if (url.endsWith('/knowledge-repositories/forge-credentials')) return jsonRes({ forgeCredentials: [] });
      if (url.endsWith('/projects')) {
        return jsonRes({ success: true, projects: [{ id: PROJECT_ID, name: 'Core Platform' }] });
      }
      if (url.endsWith('/forge-security-alerts/sources') && method === 'GET') {
        return jsonRes({ success: true, sources });
      }
      if (url.includes('/forge-security-alerts/alerts') && method === 'GET') {
        return jsonRes({ success: true, alerts });
      }
      if (url.endsWith('/forge-security-alerts/sources') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const created = {
          id: SOURCE_ID,
          forge: body.forge,
          owner: body.owner.toLowerCase(),
          repo: body.repo.toLowerCase(),
          apiBaseUrl: body.apiBaseUrl ?? 'https://api.github.com',
          projectId: body.projectId ?? null,
          accountOwnerPrincipalId: null,
          alertKinds: body.alertKinds,
          minSeverity: body.minSeverity,
          pollEnabled: body.pollEnabled,
          pollIntervalSeconds: body.pollIntervalSeconds,
          hasToken: true,
          tokenFingerprintPrefix: 'abcd1234',
          tokenReadOnlyAttested: Boolean(body.tokenReadOnlyAttested),
          tokenScopeLabel: body.tokenScopeLabel ?? null,
          webhookEnabled: Boolean(body.webhookEnabled),
          hasWebhookSecret: Boolean(body.webhookSecret),
          lastPolledAt: null,
          lastPollStatus: null,
          lastPollErrorCode: null,
          lastWebhookAt: null,
          createdAt: '2026-12-16T19:00:00Z',
          updatedAt: '2026-12-16T19:00:00Z',
        };
        sources.push(created);
        return jsonRes({ success: true, source: created }, 201);
      }
      return jsonRes({ success: false, error: 'Unhandled route' }, 404);
    });

    render(<AdminForgePage />);

    const minSeveritySelect = await screen.findByLabelText('Minimum severity') as HTMLSelectElement;
    expect(minSeveritySelect.value).toBe('high');

    const webhookToggle = screen.getByLabelText('Enable inbound webhook (off by default)') as HTMLInputElement;
    expect(webhookToggle.checked).toBe(false);

    const pollToggle = screen.getByLabelText('Enable automatic polling') as HTMLInputElement;
    expect(pollToggle.checked).toBe(true);

    const attestedCheckbox = screen.getByLabelText('Confirm dedicated read-only token (no repo write/admin scopes)') as HTMLInputElement;
    expect(attestedCheckbox.checked).toBe(false);

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Core Platform' })).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText('Owner / org'), { target: { value: 'Acme' } });
    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'RelayHall' } });
    fireEvent.change(screen.getByLabelText('Target project'), { target: { value: PROJECT_ID } });

    const tokenInput = screen.getByLabelText('Dedicated read-only token') as HTMLInputElement;
    fireEvent.change(tokenInput, { target: { value: 'github_pat_ro_never_echo_999' } });

    // Without read-only attestation checkbox, polling create is blocked client-side.
    fireEvent.click(screen.getByRole('button', { name: 'Add alert source' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/dedicated read-only token and explicit read-only attestation/i);

    fireEvent.click(attestedCheckbox);
    fireEvent.change(screen.getByLabelText('Token scope label (optional)'), {
      target: { value: 'dependabot_alerts:read' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add alert source' }));

    await waitFor(() => {
      expect(screen.getByText(/Added alert source acme\/relayhall/i)).toBeInTheDocument();
    });

    const postCall = mockFetch.mock.calls.find(
      ([url, init]) => String(url).endsWith('/forge-security-alerts/sources') && init?.method === 'POST',
    );
    expect(postCall).toBeDefined();
    const sentPayload = JSON.parse(String(postCall![1].body));
    expect(sentPayload).toMatchObject({
      forge: 'github',
      owner: 'Acme',
      repo: 'RelayHall',
      projectId: PROJECT_ID,
      minSeverity: 'high',
      pollEnabled: true,
      webhookEnabled: false,
      tokenReadOnlyAttested: true,
      tokenScopeLabel: 'dependabot_alerts:read',
    });

    // Token input must be cleared and raw secret never echoed anywhere in DOM.
    expect(tokenInput.value).toBe('');
    expect(document.body.textContent).not.toContain('github_pat_ro_never_echo_999');
    expect(screen.getByText('github: acme/relayhall')).toBeInTheDocument();
    expect(screen.getByText('Project: Core Platform')).toBeInTheDocument();
    expect(screen.getByText('Webhook off')).toBeInTheDocument();
  });

  it('supports Poll now, Pause/Resume polling, minSeverity updates, Delete, and Recent Alerts task/upstream links', async () => {
    let sources = [
      {
        id: SOURCE_ID,
        forge: 'github',
        owner: 'acme',
        repo: 'api',
        apiBaseUrl: 'https://api.github.com',
        projectId: PROJECT_ID,
        accountOwnerPrincipalId: null,
        alertKinds: ['dependabot', 'code_scanning', 'secret_scanning'],
        minSeverity: 'high',
        pollEnabled: true,
        pollIntervalSeconds: 300,
        hasToken: true,
        tokenFingerprintPrefix: 'feedface',
        tokenReadOnlyAttested: true,
        tokenScopeLabel: 'dependabot_alerts:read',
        webhookEnabled: false,
        hasWebhookSecret: false,
        lastPolledAt: '2026-12-16T18:55:00Z',
        lastPollStatus: 'ok',
        lastPollErrorCode: null,
        lastWebhookAt: null,
        createdAt: '2026-12-16T18:00:00Z',
        updatedAt: '2026-12-16T18:55:00Z',
      },
    ];
    const alerts = [
      {
        id: '99999999-9999-4999-8999-999999999999',
        sourceId: SOURCE_ID,
        forge: 'github',
        owner: 'acme',
        repo: 'api',
        alertKind: 'code_scanning',
        alertId: '14',
        upstreamState: 'open',
        severity: 'high',
        mappedPriority: 'high',
        secretType: null,
        title: '[CodeQL] Cross-site scripting',
        htmlUrl: 'https://github.com/acme/api/security/code-scanning/14',
        taskId: TASK_ID,
        firstSeenAt: '2026-12-16T18:55:00Z',
        lastSeenAt: '2026-12-16T18:55:00Z',
        resolvedAt: null,
        lastEventSource: 'poll',
      },
    ];

    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/knowledge-repositories/forge-hosts')) return jsonRes({ forgeHosts: [] });
      if (url.endsWith('/knowledge-repositories/forge-credentials')) return jsonRes({ forgeCredentials: [] });
      if (url.endsWith('/projects')) {
        return jsonRes({ success: true, projects: [{ id: PROJECT_ID, name: 'API Services' }] });
      }
      if (url.endsWith('/forge-security-alerts/sources') && method === 'GET') {
        return jsonRes({ success: true, sources });
      }
      if (url.includes('/forge-security-alerts/alerts') && method === 'GET') {
        return jsonRes({ success: true, alerts });
      }
      if (url.endsWith(`/forge-security-alerts/sources/${SOURCE_ID}/poll`) && method === 'POST') {
        return jsonRes({
          success: true,
          result: {
            sourceId: SOURCE_ID,
            status: 'ok',
            errorCode: null,
            fetchedCount: 3,
            createdTasks: 1,
            reopenedTasks: 0,
            closedTasks: 0,
            deduplicatedCount: 1,
            filteredBelowThresholdCount: 1,
          },
        });
      }
      if (url.endsWith(`/forge-security-alerts/sources/${SOURCE_ID}`) && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        sources = sources.map((src) => ({ ...src, ...body }));
        return jsonRes({ success: true, source: sources[0] });
      }
      if (url.endsWith(`/forge-security-alerts/sources/${SOURCE_ID}`) && method === 'DELETE') {
        sources = [];
        return jsonRes({ success: true, deleted: true });
      }
      return jsonRes({ success: false, error: 'Unhandled route' }, 404);
    });

    render(<AdminForgePage />);

    const alertsTable = await screen.findByRole('table');
    expect(within(alertsTable).getByText('[CodeQL] Cross-site scripting')).toBeInTheDocument();
    expect(within(alertsTable).getByRole('link', { name: 'Task' })).toHaveAttribute(
      'href',
      `/dashboard/tasks/${TASK_ID}`,
    );
    expect(within(alertsTable).getByRole('link', { name: 'Upstream' })).toHaveAttribute(
      'href',
      'https://github.com/acme/api/security/code-scanning/14',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Poll now' }));
    await waitFor(() => {
      expect(screen.getByText(/Polled acme\/api \(ok\): 1 created, 0 closed, 1 deduplicated, 1 below min severity/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Pause polling' }));
    await waitFor(() => {
      expect(screen.getByText(/Paused polling for acme\/api/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Resume polling' })).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText('Minimum severity for acme/api'), { target: { value: 'critical' } });
    await waitFor(() => {
      expect(screen.getByText(/Updated minimum severity for acme\/api to critical/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(screen.getByText(/Deleted alert source acme\/api/i)).toBeInTheDocument();
      expect(screen.getByText('No Forge security alert sources configured yet.')).toBeInTheDocument();
    });
  });
});
