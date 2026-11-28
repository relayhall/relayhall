/*
 * Budgets enrolment on My connections (owner ruling E492, Budgets design
 * section 3.2; slice H2).
 *
 * The card decides no authority: it reads GET /connector-holds/enrolment,
 * sends the act, answers the board's step-up challenge for exactly that act
 * and target, and sends it once more (the calls `relayhall holds enrol | leave`
 * make), then shows what the board answered, a refusal included. The secret is
 * shown once, after enrolling.
 */
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BudgetsEnrolment } from './BudgetsEnrolment';

const fetchMock = vi.fn();
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));
const asked: Array<{ action: string; targetId: string }> = [];
vi.mock('../access/useStepUpRetry', () => ({
  useStepUpRetry: () => ({
    askForToken: async (challenge: { action: string; targetId: string }) => { asked.push(challenge); return 'step-up-token'; },
    retryDialog: null,
  }),
}));

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ENROLMENT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const HOLDER = 'hhhhhhhh-hhhh-4hhh-8hhh-hhhhhhhhhhhh';

const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
const challenge = (action: string, targetId: string) => reply(403, {
  success: false, code: 'STEP_UP_REQUIRED', message: 'step-up', stepUp: { error: 'insufficient_user_authentication', action, targetId },
});

let enrolled = false;
let enrolReply: () => unknown = () => reply(201, { success: true, enrolment: { id: ENROLMENT, connectorId: HOLDER, scopes: ['holds:write'] },
  credential: { secretOnce: 'rh_dev_fixture.secret', scopes: ['holds:write'], transport: 'api' } });

beforeEach(() => {
  enrolled = false;
  asked.length = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const target = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (target.endsWith('/connector-holds/enrolment') && (!init || !init.method || init.method === 'GET')) {
      return reply(200, enrolled
        ? { enrolled: true, enrolment: { id: ENROLMENT, connectorId: HOLDER, connectorHandle: 'connector-budgets', enrolledAt: '2026-10-29T08:00:00.000Z', liveCredentials: 1 } }
        : { enrolled: false, enrolment: null });
    }
    if (target.endsWith('/connector-holds/enrolment') && init?.method === 'POST') {
      if (!body.stepUpToken) return challenge('connector.hold.enrol', ACCOUNT);
      const answer = enrolReply();
      if ((answer as any).status === 201) enrolled = true;
      return answer;
    }
    if (target.endsWith('/connector-holds/enrolment/leave') && init?.method === 'POST') {
      if (!body.stepUpToken) return challenge('connector.hold.leave', ENROLMENT);
      enrolled = false;
      return reply(200, { success: true, revokedCredentials: ['c1'], closedHolds: ['h1', 'h2'] });
    }
    throw new Error(`unexpected fetch: ${target}`);
  });
});

afterEach(() => cleanup());

const posts = () => fetchMock.mock.calls.filter(([, init]: any[]) => init?.method === 'POST')
  .map(([url, init]: any[]) => [String(url).replace(/^.*\/api/, ''), JSON.parse(String(init.body))]);

describe('Budgets enrolment card (E492, H2)', () => {
  it('enrols: the act, the board step-up for exactly that act and target, the act once more; the secret once', async () => {
    render(<BudgetsEnrolment />);
    await userEvent.click(await screen.findByRole('button', { name: /Enrol in Budgets/ }));
    expect(await screen.findByLabelText('Hold connection credential')).toHaveTextContent('rh_dev_fixture.secret');
    expect(asked).toEqual([expect.objectContaining({ action: 'connector.hold.enrol', targetId: ACCOUNT })]);
    expect(posts()).toEqual([['/connector-holds/enrolment', {}], ['/connector-holds/enrolment', { stepUpToken: 'step-up-token' }]]);
    expect(await screen.findByRole('button', { name: /Leave Budgets/ })).toBeInTheDocument();
    expect(screen.getByText(/connector-budgets/)).toBeInTheDocument();
  });

  it('leaves with the step-up bound to the enrolment the board names, and says what it closed', async () => {
    enrolled = true;
    render(<BudgetsEnrolment />);
    await userEvent.click(await screen.findByRole('button', { name: /Leave Budgets/ }));
    expect(await screen.findByText(/1 credential\(s\) revoked and 2 hold\(s\)/)).toBeInTheDocument();
    expect(asked).toEqual([expect.objectContaining({ action: 'connector.hold.leave', targetId: ENROLMENT })]);
    expect(posts().map(([path]) => path)).toEqual(['/connector-holds/enrolment/leave', '/connector-holds/enrolment/leave']);
    expect(await screen.findByRole('button', { name: /Enrol in Budgets/ })).toBeInTheDocument();
  });

  it('shows the board refusal (a viewer) and no credential', async () => {
    enrolReply = () => reply(403, { success: false, code: 'HOLD_ENROLMENT_READ_ONLY_ROLE', message: 'A viewer session never enrols' });
    render(<BudgetsEnrolment />);
    await userEvent.click(await screen.findByRole('button', { name: /Enrol in Budgets/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('A viewer session never enrols');
    expect(screen.queryByLabelText('Hold connection credential')).toBeNull();
  });

  it('renders nothing when the board cannot answer the enrolment read', async () => {
    fetchMock.mockImplementation(async () => reply(404, { success: false }));
    const { container } = render(<BudgetsEnrolment />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
