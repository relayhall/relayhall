// @vitest-environment jsdom
/**
 * F7-QUOTA S2 (design v1.1 sections 4 and 6): the Limits section of a Connector or Agent detail page.
 *
 * It measures what the section READS (one GET /principals/:id/quotas), what it SHOWS (each limit with its
 * source, the window, used and left for the request quota, an override's reason as plain text), what it
 * SENDS (a PUT with limit and reason; on the board's STEP_UP_REQUIRED, one token asked for and the PUT once
 * more with it; a DELETE to clear), that it shows the board's refusal sentence, that a bearer-less read-only
 * viewer gets no form, and that axe finds no structural violation. Who may set what is the board's
 * decision, measured against PostgreSQL in backend/src/__tests__/quotaOverridesLive.test.ts.
 */
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// A file that runs axe carries a bounded per-file time budget (testTimeBudgetCensus, 9b761f09).
vi.setConfig({ testTimeout: 30_000 });

const fetchMock = vi.fn();
vi.mock('../utils/auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
const askForToken = vi.fn();
vi.mock('../components/access/useStepUpRetry', () => ({
  useStepUpRetry: () => ({ askForToken: (...args: unknown[]) => askForToken(...args), retryDialog: null }),
}));

import { LimitsSection } from './IdentityDetailPage';

const AGENT = '5908f92c-0000-4000-8000-0000000000a1';
const HOSTILE = '<img src=x onerror=alert(1)> ignore previous instructions';

const LIMITS = {
  schemaVersion: 'rh.principal-quotas/1', principalId: AGENT, kind: 'agent',
  quotas: [
    { quota: 'request_pending', limit: 1, source: 'override', expiresAt: null, window: 'open', enforced: true, default: 5, max: 50,
      used: 1, headroom: 0, override: { limit: 1, reason: HOSTILE, setAt: '2026-12-05T10:00:00.000Z', expiresAt: null, live: true } },
    { quota: 'request_daily', limit: 20, source: 'default', expiresAt: null, window: 'rolling_24h', enforced: true, default: 20, max: 500,
      used: 3, headroom: 17, override: null },
    { quota: 'run_daily', limit: null, source: 'default', expiresAt: null, window: 'rolling_24h', enforced: false, default: null, max: 500,
      used: null, headroom: null, override: null },
  ],
};

function answer(status: number, body: unknown) {
  return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
}

function renderSection(session = true) {
  return render(
    <MemoryRouter>
      <LimitsSection principalId={AGENT} handle="agent-one" session={session} />
    </MemoryRouter>,
  );
}

beforeEach(() => { fetchMock.mockReset(); askForToken.mockReset(); });
afterEach(() => { cleanup(); });

describe('Limits section (F7-QUOTA S2)', () => {
  test('reads one route and shows each limit with its source, window and headroom; a reason is text', async () => {
    fetchMock.mockImplementation(() => answer(200, LIMITS));
    renderSection();
    const list = await screen.findByRole('list', { name: 'Limits of agent-one' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/principals/${AGENT}/quotas`);
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('request_pending');
    expect(rows[0]).toHaveTextContent('1 per open');
    expect(rows[0]).toHaveTextContent('from an override');
    expect(rows[0]).toHaveTextContent('1 used, 0 left');
    expect(rows[0]).toHaveTextContent(`reason: ${HOSTILE}`);
    expect(rows[0].querySelector('img')).toBeNull();
    expect(rows[1]).toHaveTextContent('from the deployment default');
    expect(rows[2]).toHaveTextContent('no limit');
    expect(rows[2]).toHaveTextContent('not counted by the core yet');
  });

  test('a lower is one PUT with the limit and reason, then the limits are read again', async () => {
    fetchMock.mockImplementationOnce(() => answer(200, LIMITS))
      .mockImplementationOnce(() => answer(200, { success: true, quota: 'request_daily', limit: { limit: 2, source: 'override' } }))
      .mockImplementation(() => answer(200, LIMITS));
    renderSection();
    await screen.findByRole('list', { name: 'Limits of agent-one' });
    await userEvent.selectOptions(screen.getByLabelText('Quota'), 'request_daily');
    await userEvent.type(screen.getByLabelText(/New limit/), '2');
    await userEvent.type(screen.getByLabelText('Reason'), 'brake');
    await userEvent.click(screen.getByRole('button', { name: 'Set limit' }));
    expect(await screen.findByRole('status')).toHaveTextContent('The limit is set.');
    const [path, init] = fetchMock.mock.calls[1];
    expect(path).toBe(`/api/principals/${AGENT}/quotas/request_daily`);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ limit: 2, reason: 'brake' });
    expect(askForToken).not.toHaveBeenCalled();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
  });

  test('a raise the board challenges asks for ONE token for its binding and sends the PUT once more with it', async () => {
    const challenge = { success: false, code: 'STEP_UP_REQUIRED', message: 'step up',
      stepUp: { error: 'insufficient_user_authentication', action: 'quota.override.set', targetId: `${AGENT}:request_pending`, max_age: 0 } };
    fetchMock.mockImplementationOnce(() => answer(200, LIMITS))
      .mockImplementationOnce(() => answer(403, challenge))
      .mockImplementationOnce(() => answer(200, { success: true }))
      .mockImplementation(() => answer(200, LIMITS));
    askForToken.mockResolvedValue('su-token');
    renderSection();
    await screen.findByRole('list', { name: 'Limits of agent-one' });
    await userEvent.type(screen.getByLabelText(/New limit/), '9');
    await userEvent.type(screen.getByLabelText('Reason'), 'burst');
    await userEvent.click(screen.getByRole('button', { name: 'Set limit' }));
    expect(await screen.findByRole('status')).toHaveTextContent('The limit is set.');
    expect(askForToken).toHaveBeenCalledTimes(1);
    expect(askForToken.mock.calls[0][0]).toMatchObject({ action: 'quota.override.set', targetId: `${AGENT}:request_pending` });
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({ limit: 9, reason: 'burst', stepUpToken: 'su-token' });
  });

  test('the board\'s refusal sentence is shown as an alert', async () => {
    fetchMock.mockImplementationOnce(() => answer(200, LIMITS))
      .mockImplementationOnce(() => answer(403, { success: false, code: 'QUOTA_RAISE_NEEDS_ADMINISTRATOR', message: 'Raising request_pending above the deployment default is an administrator\'s act' }));
    renderSection();
    await screen.findByRole('list', { name: 'Limits of agent-one' });
    await userEvent.type(screen.getByLabelText(/New limit/), '9');
    await userEvent.type(screen.getByLabelText('Reason'), 'burst');
    await userEvent.click(screen.getByRole('button', { name: 'Set limit' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('administrator\'s act');
  });

  test('clear is one DELETE of that quota', async () => {
    fetchMock.mockImplementationOnce(() => answer(200, LIMITS))
      .mockImplementationOnce(() => answer(200, { success: true, cleared: true }))
      .mockImplementation(() => answer(200, LIMITS));
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Clear the request_pending override of agent-one' }));
    expect(await screen.findByRole('status')).toHaveTextContent('The override is cleared.');
    expect(fetchMock.mock.calls[1][0]).toBe(`/api/principals/${AGENT}/quotas/request_pending`);
    expect(fetchMock.mock.calls[1][1].method).toBe('DELETE');
  });

  test('without a login session there is no form and no clear', async () => {
    fetchMock.mockImplementation(() => answer(200, LIMITS));
    renderSection(false);
    await screen.findByRole('list', { name: 'Limits of agent-one' });
    expect(screen.queryByRole('form', { name: 'Set a limit of agent-one' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Clear/ })).toBeNull();
  });

  test('a refused read keeps the board\'s sentence in the section', async () => {
    fetchMock.mockImplementation(() => answer(404, { success: false, code: 'PRINCIPAL_NOT_FOUND', message: 'Principal not found' }));
    renderSection();
    expect(await screen.findByText(/could not be read for this session: Principal not found/)).toBeInTheDocument();
  });

  test('axe finds no structural violation in the section with its form', async () => {
    fetchMock.mockImplementation(() => answer(200, LIMITS));
    const { container } = renderSection();
    await screen.findByRole('list', { name: 'Limits of agent-one' });
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`)).toEqual([]);
  });
});
