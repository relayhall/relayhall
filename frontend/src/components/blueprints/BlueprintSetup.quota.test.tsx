// @vitest-environment jsdom
/**
 * F7-QUOTA S3 (card 5908f92c; design v1.1 sections 4 and 7, C4): workflow setup with a new Warrant takes the
 * caps (most Agents at once, in total) and the limits its Agents take by default. Empty fields send nothing
 * (the deployment default). A rh.blueprint/1.3 suggestion is shown with the plan and is never applied unless
 * the person uses it, which fills the fields and returns to the form for a fresh preview.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { BlueprintSetup } from './BlueprintSetup';
import { chooseIdentityValue } from '../principals/identityPickerTestUtils';

// Whole-component renders with an identity tree and a dialog; same bounded budget as the step-up test.
vi.setConfig({ testTimeout: 30_000 });

const fetchMock = vi.fn();
vi.mock('../../utils/auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

const HOLDER = '22222222-2222-4222-8222-222222222222';
const PROFILE = '33333333-3333-4333-8333-333333333333';
let suggestion: Record<string, number> | undefined;
const previews = () => fetchMock.mock.calls
  .filter(([url]) => String(url).endsWith('/setup/preview'))
  .map(([, options]) => JSON.parse(String((options as RequestInit).body)));
const setups = () => fetchMock.mock.calls
  .filter(([url]) => String(url).endsWith('/setup'))
  .map(([, options]) => JSON.parse(String((options as RequestInit).body)));

beforeEach(() => {
  suggestion = undefined;
  vi.stubGlobal('crypto', { randomUUID: () => 'setup-confirmation-0000001' });
  fetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
    if (url.endsWith('/auth/step-up/methods')) return reply(200, { success: true, methods: ['password'], preferred: 'password' });
    if (url.endsWith('/auth/step-up')) return reply(200, { success: true, stepUpToken: 'rhsu_token_1' });
    if (url.endsWith('/access-profiles')) return reply(200, { success: true, profiles: [{ id: PROFILE, name: 'Reporter' }] });
    if (url.endsWith('/principals')) return reply(200, { success: true, principals: [{ id: HOLDER, handle: 'workflow-connector', kind: 'service' }] });
    if (url.endsWith('/setup/preview')) {
      const sent = JSON.parse(String(options?.body)).createWarrant;
      return reply(200, { success: true, plan: {
        instantiationId: 'instance', projectId: 'project', warrantId: null, requiresStepUp: true,
        createWarrant: { name: 'Blueprint workflow', anchors: [], ...sent }, grants: [],
        tasks: [{ id: 'task', revision: 'a'.repeat(32), title: 'Investigate', phaseId: 'phase', executionProfile: { serviceId: 'service', descriptorVersion: 2, options: {} } }],
        allParked: true, assignmentOnly: false, confirmationHash: 'b'.repeat(64),
        ...(suggestion ? { quotaSuggestion: suggestion } : {}),
      } });
    }
    if (url.endsWith('/setup')) return reply(200, { success: true, instantiationId: 'instance', taskIds: ['task'], warrantId: 'w', assigned: true, armed: false });
    return reply(200, { success: true });
  });
});
afterEach(() => { cleanup(); fetchMock.mockReset(); vi.unstubAllGlobals(); });

async function fillNewWarrant(extra: Record<string, string> = {}) {
  render(<BlueprintSetup instantiationId="instance" />);
  fireEvent.change(screen.getByLabelText('Workflow authority'), { target: { value: 'new' } });
  await screen.findByRole('option', { name: 'Reporter' });
  const holder = screen.getByLabelText('Workflow Connector or service Account');
  fireEvent.click(holder);
  await screen.findByRole('treeitem', { name: /^workflow-connector/ });
  chooseIdentityValue(holder, HOLDER);
  fireEvent.change(screen.getByLabelText('Published access profile'), { target: { value: PROFILE } });
  fireEvent.change(screen.getByLabelText('Warrant expiry (UTC)'), { target: { value: '2026-11-01T12:00' } });
  for (const [label, value] of Object.entries(extra)) fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview execution setup' }));
  await screen.findByRole('button', { name: 'Confirm execution setup' });
}

test('empty caps and limits send nothing: the deployment defaults apply', async () => {
  await fillNewWarrant();
  expect(previews()).toEqual([{ createWarrant: { holderPrincipalId: HOLDER, ceilingProfileId: PROFILE, expiresAt: '2026-11-01T12:00:00.000Z' } }]);
  expect(screen.queryByRole('button', { name: 'Use the suggested limits' })).not.toBeInTheDocument();
});

test('the caps and the Agent limits are previewed and confirmed exactly as entered', async () => {
  await fillNewWarrant({ 'Most Agents at once': '2', 'Most Agents in total': '9', 'Open requests per Agent': '1', 'Agent runs per 24 hours': '4' });
  const createWarrant = {
    holderPrincipalId: HOLDER, ceilingProfileId: PROFILE, expiresAt: '2026-11-01T12:00:00.000Z',
    maxConcurrent: 2, maxTotal: 9, agentQuota: { request_pending: 1, run_daily: 4 },
  };
  expect(previews()).toEqual([{ createWarrant }]);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm execution setup' }));
  const dialog = within(await screen.findByRole('dialog'));
  fireEvent.change(await dialog.findByLabelText('Password'), { target: { value: 'test-password' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  expect(await screen.findByText('Execution was assigned. No Tasks were armed.')).toBeInTheDocument();
  // The confirmed body carries the six setup fields only, never the plan's name or anchors.
  expect(setups()[0]).toEqual({
    createWarrant, stepUpToken: 'rhsu_token_1', tasks: [{ id: 'task', revision: 'a'.repeat(32) }], confirmationHash: 'b'.repeat(64),
  });
});

test('a 1.3 suggestion is shown, not applied; using it fills the limits and asks for a fresh preview', async () => {
  suggestion = { request_pending: 2, run_daily: 3 };
  await fillNewWarrant({ 'Requests per Agent per 24 hours': '7' });
  expect(previews()[0].createWarrant.agentQuota).toEqual({ request_daily: 7 });
  expect(screen.getByText(/This Blueprint suggests Agent limits: Open requests per Agent 2; Agent runs per 24 hours 3\./)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Use the suggested limits' }));
  expect(screen.queryByRole('button', { name: 'Confirm execution setup' })).not.toBeInTheDocument();
  expect(screen.getByLabelText('Open requests per Agent')).toHaveValue(2);
  expect(screen.getByLabelText('Agent runs per 24 hours')).toHaveValue(3);
  expect(screen.getByLabelText('Requests per Agent per 24 hours')).toHaveValue(7);
  fireEvent.click(screen.getByRole('button', { name: 'Preview execution setup' }));
  await screen.findByRole('button', { name: 'Confirm execution setup' });
  expect(previews()[1].createWarrant.agentQuota).toEqual({ request_pending: 2, request_daily: 7, run_daily: 3 });
  expect(setups()).toHaveLength(0);
});
