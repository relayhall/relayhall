// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { InvokerDisclosurePanel } from './InvokerDisclosurePanel';

const mockFetch = vi.fn();
const mockAskForToken = vi.fn();

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => mockFetch(...args),
}));

vi.mock('../access/useStepUpRetry', () => ({
  useStepUpRetry: () => ({
    askForToken: (...args: unknown[]) => mockAskForToken(...args),
    retryDialog: null,
  }),
}));

const SERVICE_ID = '11111111-1111-4111-8111-111111111111';
const GROUP_A = '22222222-2222-4222-8222-222222222222';
const GROUP_B = '33333333-3333-4333-8333-333333333333';

function jsonRes(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe('InvokerDisclosurePanel (V-219 R5 & Q4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('loads ids-only disclosure, resolves Group names via GET /groups, narrows directly as owner, and files widening requests', async () => {
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/services/${SERVICE_ID}/invoker-disclosure`) && (!init || !init.method || init.method === 'GET')) {
        return jsonRes({
          success: true,
          invokerDisclosure: {
            serviceId: SERVICE_ID,
            standing: 'owner',
            groupIds: [GROUP_A],
            subjectMode: 'direct',
            handleDisclosed: true,
            pushEnabled: true,
          },
        });
      }
      if (url.endsWith('/groups')) {
        return jsonRes({
          success: true,
          groups: [
            { id: GROUP_A, name: 'Platform Ops', status: 'active' },
            { id: GROUP_B, name: 'Security Reviewers', status: 'active' },
          ],
        });
      }
      if (url.endsWith(`/services/${SERVICE_ID}/invoker-disclosure`) && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        return jsonRes({
          success: true,
          invokerDisclosure: {
            serviceId: SERVICE_ID,
            standing: 'owner',
            groupIds: body.groupIds ?? [GROUP_A],
            subjectMode: body.subjectMode ?? 'direct',
            handleDisclosed: body.handleDisclosed ?? true,
            pushEnabled: body.pushEnabled ?? true,
          },
        });
      }
      if (url.endsWith('/approvals/requests') && init?.method === 'POST') {
        return jsonRes({ success: true, approval: { id: 'appr-123' } }, 202);
      }
      return jsonRes({ success: false }, 404);
    });

    render(<InvokerDisclosurePanel serviceId={SERVICE_ID} connectorName="Runner A" />);

    expect(await screen.findByText('Platform Ops')).toBeInTheDocument();
    expect(screen.getByText('Direct (Account principal id)')).toBeInTheDocument();
    expect(screen.getByText('Disclosed on pull')).toBeInTheDocument();

    // Owner narrows directly: remove disclosed group & switch to pairwise.
    fireEvent.click(screen.getByRole('button', { name: 'Remove group' }));
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining(`/services/${SERVICE_ID}/invoker-disclosure`),
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ groupIds: [] }) }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'Switch to pairwise' }));
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining(`/services/${SERVICE_ID}/invoker-disclosure`),
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ subjectMode: 'pairwise' }) }),
      );
    });

    // Owner cannot widen directly; submits a connector.invoker_disclosure widening request instead.
    expect(screen.queryByRole('button', { name: 'Switch to direct (step-up)' })).not.toBeInTheDocument();
    const groupSelect = screen.getByLabelText('Request adding a Group (admin approval)');
    fireEvent.change(groupSelect, { target: { value: GROUP_B } });
    fireEvent.click(screen.getByRole('button', { name: 'Request widening' }));

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/approvals/requests'),
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"targetType":"connector.invoker_disclosure"'),
        }),
      );
    });
    expect(await screen.findByText(/appr-123/)).toBeInTheDocument();
  });

  it('retries administrator widening PUT with single-use step-up token on 403 STEP_UP_REQUIRED', async () => {
    let putCount = 0;
    mockAskForToken.mockResolvedValue('stepup-tok-1');
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/services/${SERVICE_ID}/invoker-disclosure`) && (!init || !init.method || init.method === 'GET')) {
        return jsonRes({
          success: true,
          invokerDisclosure: {
            serviceId: SERVICE_ID,
            standing: 'administrator',
            groupIds: [],
            subjectMode: 'pairwise',
            handleDisclosed: false,
            pushEnabled: true,
          },
        });
      }
      if (url.endsWith('/groups')) {
        return jsonRes({ success: true, groups: [] });
      }
      if (url.endsWith(`/services/${SERVICE_ID}/invoker-disclosure`) && init?.method === 'PUT') {
        putCount += 1;
        const body = JSON.parse(String(init.body));
        if (!body.stepUpToken) {
          return jsonRes({
            success: false,
            code: 'STEP_UP_REQUIRED',
            stepUp: {
              error: 'insufficient_user_authentication',
              action: 'service.invoker_disclosure.widen',
              targetId: SERVICE_ID,
              max_age: 0,
            },
          }, 403);
        }
        return jsonRes({
          success: true,
          invokerDisclosure: {
            serviceId: SERVICE_ID,
            standing: 'administrator',
            groupIds: [],
            subjectMode: 'direct',
            handleDisclosed: false,
            pushEnabled: true,
          },
        });
      }
      return jsonRes({ success: false }, 404);
    });

    render(<InvokerDisclosurePanel serviceId={SERVICE_ID} connectorName="Runner B" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch to direct (step-up)' }));

    await waitFor(() => expect(putCount).toBe(2));
    expect(mockAskForToken).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Direct (Account principal id)')).toBeInTheDocument();
  });
});
