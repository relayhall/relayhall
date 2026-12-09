// @vitest-environment jsdom
/**
 * The CLI hand-off confirmation page (CLI step-up design sections 4.1, 4.2,
 * 4.5, 6; slice CS-3). The page is a VIEW over the board's page model and a
 * set of refusals: it renders only what it can render exactly (fail closed),
 * offers only the step-up arm a hand-off requires, posts the person's own
 * password to the hand-off approve route and never to POST /auth/step-up, and
 * follows only a loopback redirect. Each of those guards has a test below that
 * a one-line mutant of the guard turns red (scripts in the lane receipt).
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliHandoffPage, CLI_HANDOFF_ROUTE } from './CliHandoffPage';
import { TYPED_BACK_WARNING } from '../components/cliHandoff/cliHandoff';

vi.setConfig({ testTimeout: 30_000 });

const mocks = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../utils/auth', () => ({ authenticatedFetch: mocks.authenticatedFetch }));

const HANDOFF_ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const APPROVAL_ID = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b';
const CREDENTIAL_ID = '2b3c4d5e-6f70-4a81-9b2c-3d4e5f6a7b8c';
const CONNECTOR_ID = '3c4d5e6f-7081-4b92-8c3d-4e5f6a7b8c9d';
const GRANT_A = '4d5e6f70-8192-4ca3-9d4e-5f6a7b8c9d0e';
const GRANT_B = '5e6f7081-92a3-4db4-8e5f-6a7b8c9d0e1f';
const FINGERPRINT = 'ab'.repeat(32);

type Reply = { status: number; body: unknown };
const json = ({ status, body }: Reply) => Promise.resolve({
  ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body),
} as unknown as Response);

interface Calls { url: string; method: string; body: unknown }
let calls: Calls[] = [];
let routes: Record<string, (body: unknown) => Reply> = {};

function serve(table: Record<string, (body: unknown) => Reply>) {
  routes = table;
  mocks.authenticatedFetch.mockImplementation((input: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url: input, method, body });
    const handler = routes[`${method} ${input}`];
    return json(handler ? handler(body) : { status: 404, body: { code: 'UNROUTED' } });
  });
}

const requestedBy = {
  principalId: CONNECTOR_ID, handle: 'conn-terminal', displayName: 'My terminal', credentialId: CREDENTIAL_ID,
  credentialLabel: 'laptop key', requesterFlagSince: '2026-10-30T10:00:00.000Z', sourceIp: '203.0.113.7',
  clientVersion: '1.0.0', clientLabelAsDescribed: 'work-laptop',
};

function handoff(over: Record<string, unknown> = {}) {
  return {
    id: HANDOFF_ID, kind: 'act', act: 'approval.approve', method: 'POST', route: `/approvals/${APPROVAL_ID}/approve`,
    state: 'pending', expiresAt: new Date(Date.now() + 300_000).toISOString(),
    request: { editedScopes: ['tasks:read'] }, bodyDigest: '0123456789abcdef',
    stepUp: { action: 'approval.decide', targetId: APPROVAL_ID },
    pairingPhrase: 'amber falcon river', typedBack: true, requestedBy, requesterIsFiler: false,
    ...over,
  };
}

const grantApproval = {
  id: APPROVAL_ID, kind: 'grant', status: 'pending', requesterPrincipalId: CONNECTOR_ID, requesterHandle: 'conn-terminal',
  targetTaskId: null, targetTaskTitle: null, requestedScopes: ['tasks:read'],
  requestedRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [GRANT_A], verbs: ['read'] }],
  approvedScopes: null, lapseReason: null, denialReason: null, requestedAt: '2026-11-01T09:00:00.000Z',
  pendingExpiresAt: null, collectExpiresAt: null,
  accessRequest: {
    reason: 'Need to read the card.', granteePrincipalId: CONNECTOR_ID, granteeHandle: 'owner-account',
    requestedExpiresAt: '2026-11-20T00:00:00.000Z', approvedExpiresAt: null, relatedTaskId: null, relatedTaskTitle: null,
    relatedPhaseId: null, relatedPhaseName: null, relatedProjectId: null, relatedProjectTitle: null, createdGrantIds: [],
    ruleViews: [{ resourceType: 'task', selectorForm: 'exact', verbs: ['read'], objects: [{ id: GRANT_A, title: 'The card' }], allOfType: null }],
  },
};

const PAGE = `GET /api/auth/cli-handoffs/${HANDOFF_ID}`;
const APPROVE = `POST /api/auth/cli-handoffs/${HANDOFF_ID}/approve`;
const DENY = `POST /api/auth/cli-handoffs/${HANDOFF_ID}/deny`;
const METHODS = 'GET /api/auth/step-up/methods';

const page = (h: unknown, target: unknown): Reply => ({ status: 200, body: { success: true, handoff: h, target } });
const approvalTarget = (approval: unknown) => ({ status: 'found', renderer: 'approval-decision', view: { approval, decision: null, viewer: null } });

function renderPage(entry = `/cli-handoff/${HANDOFF_ID}`) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route {...CLI_HANDOFF_ROUTE} element={<CliHandoffPage />} />
        <Route path="*" element={<p>Not this page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

const assign = vi.fn();
beforeEach(() => {
  calls = [];
  mocks.authenticatedFetch.mockReset();
  assign.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, assign, origin: 'https://board.example.test' } });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function audit(container: HTMLElement): Promise<string> {
  const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
  return results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`).join('\n');
}

describe('what the page shows (section 4.2)', () => {
  test('the act, the pairing phrase, the requester as verified, the body digest and the deny warning', async () => {
    serve({ [PAGE]: () => page(handoff(), approvalTarget(grantApproval)) });
    const { container } = renderPage();
    await screen.findByRole('heading', { name: 'Confirm a request from your terminal' });
    expect(screen.getByText('amber falcon river')).toBeInTheDocument();
    expect(screen.getByText('Check this matches your terminal.')).toBeInTheDocument();
    expect(screen.getByText('If you did not just ask for this in your own terminal, choose Deny.')).toBeInTheDocument();
    expect(screen.getByText('0123456789abcdef')).toBeInTheDocument();
    expect(screen.getByText(/My terminal \(conn-terminal\)/)).toBeInTheDocument();
    expect(screen.getByText(/laptop key/)).toBeInTheDocument();
    expect(screen.getByText('(as the program describes itself)')).toBeInTheDocument();
    expect(screen.getByText('203.0.113.7')).toBeInTheDocument();
    // The approval as the drawer renders it, and every field the program sends.
    expect(screen.getByText('The card')).toBeInTheDocument();
    expect(screen.getByText('editedScopes')).toBeInTheDocument();
    expect(screen.getByText('["tasks:read"]')).toBeInTheDocument();
    expect(await audit(container)).toBe('');
  });

  test('the program that filed the request is named as its filer', async () => {
    serve({ [PAGE]: () => page(handoff({ requesterIsFiler: true }), approvalTarget(grantApproval)) });
    renderPage();
    await screen.findByText('This program also filed the request it asks you to decide.');
  });

  test('a break-glass sign-in is told to sign in with its own account', async () => {
    serve({ [PAGE]: () => ({ status: 403, body: { code: 'HANDOFF_STORED_SESSION_REQUIRED' } }) });
    renderPage();
    await screen.findByRole('heading', { name: 'Sign in with your own account' });
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  test('an absent or unreadable hand-off is one "No such request"', async () => {
    serve({ [PAGE]: () => ({ status: 404, body: { code: 'HANDOFF_NOT_FOUND' } }) });
    renderPage();
    await screen.findByRole('heading', { name: 'No such request' });
  });
});

describe('fail closed on what the page cannot render exactly (section 6.1, N4)', () => {
  const cases: Array<[string, unknown]> = [
    ['an approval kind without a renderer', approvalTarget({ ...grantApproval, kind: 'skill-publish' })],
    ['a change target type without a renderer', approvalTarget({ ...grantApproval, kind: 'change', change: { targetType: 'knowledge.source_register', spec: {} } })],
    ['a renderer key the page does not know', { status: 'found', renderer: 'warrant-create', view: {} }],
    ['the board saying it is not renderable', { status: 'not_renderable', kind: 'skill-publish' }],
    ['a grant request without its facts', approvalTarget({ ...grantApproval, accessRequest: undefined })],
  ];
  test.each(cases)('%s offers Deny and no Approve', async (_name, target) => {
    serve({ [PAGE]: () => page(handoff(), target) });
    renderPage();
    await screen.findByText(/decided on the dashboard, not from a terminal/);
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();
  });

  test('a target that is not found is the concealed not-found, with no Approve', async () => {
    serve({ [PAGE]: () => page(handoff(), { status: 'not_found' }) });
    renderPage();
    await screen.findByText(/does not exist, has expired, or is not one you can see/);
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  test('a hand-off no longer pending offers nothing', async () => {
    serve({ [PAGE]: () => page(handoff({ state: 'closed' }), null) });
    renderPage();
    await screen.findByText(/no longer waiting for a decision \(closed\)/);
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
  });
});

describe('the step-up arm of a hand-off approval (section 4.5, C16, R2-B1)', () => {
  test('an Account with single sign-on confirms through its Identity provider only: no password anywhere', async () => {
    serve({
      [PAGE]: () => page(handoff(), approvalTarget(grantApproval)),
      [METHODS]: () => ({ status: 200, body: { methods: ['password', 'sso'], preferred: 'password' } }),
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('button', { name: 'Continue with single sign-on' });
    expect(within(dialog).queryByLabelText('Password')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Use password instead' })).toBeNull();
  });

  test('a password Account types its own password, which goes to the hand-off approve route and never to /auth/step-up', async () => {
    serve({
      [PAGE]: () => page(handoff(), approvalTarget(grantApproval)),
      [METHODS]: () => ({ status: 200, body: { methods: ['password'], preferred: 'password' } }),
      [APPROVE]: () => ({ status: 200, body: { success: true, state: 'approved', code: 'K7Q2M9XD', codeExpiresAt: new Date(Date.now() + 60_000).toISOString(), redirectTo: null } }),
    });
    const user = userEvent.setup();
    const { container } = renderPage();
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(await within(dialog).findByLabelText('Password'), 'my-own-password');
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { name: /Approved: type this code/ });
    expect(calls.some((call) => call.url === '/api/auth/step-up')).toBe(false);
    const approve = calls.filter((call) => `${call.method} ${call.url}` === APPROVE);
    expect(approve).toHaveLength(1);
    expect(approve[0].body).toEqual({ password: 'my-own-password' });
    // Typed back (section 4.1): the code and the warning, verbatim.
    expect(screen.getByText('K7Q2M9XD')).toBeInTheDocument();
    expect(screen.getByText(`${TYPED_BACK_WARNING}.`)).toBeInTheDocument();
    expect(await audit(container)).toBe('');
  });

  test('a wrong password keeps the dialog open with the board’s named refusal', async () => {
    serve({
      [PAGE]: () => page(handoff(), approvalTarget(grantApproval)),
      [METHODS]: () => ({ status: 200, body: { methods: ['password'] } }),
      [APPROVE]: () => ({ status: 403, body: { code: 'HANDOFF_PASSWORD_INVALID' } }),
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(await within(dialog).findByLabelText('Password'), 'wrong');
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('That password does not match your account.');
  });

  test('a methods read that fails offers no proof at all (fail closed)', async () => {
    serve({
      [PAGE]: () => page(handoff(), approvalTarget(grantApproval)),
      [METHODS]: () => ({ status: 503, body: {} }),
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('button', { name: 'Check again' });
    expect(within(dialog).queryByLabelText('Password')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Continue with single sign-on' })).toBeNull();
    expect(within(dialog).getByText(/approved only with the proof your account requires/)).toBeInTheDocument();
  });
});

describe('the return to the terminal (section 4.1)', () => {
  const approveWith = (redirectTo: string | null) => ({
    [PAGE]: () => page(handoff({ typedBack: redirectTo === null }), approvalTarget(grantApproval)),
    [METHODS]: () => ({ status: 200, body: { methods: ['password'] } }),
    [APPROVE]: () => ({ status: 200, body: { success: true, state: 'approved', code: 'c0de', codeExpiresAt: null, redirectTo } }),
  });
  async function approveOnce() {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(await within(dialog).findByLabelText('Password'), 'pw');
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
  }

  test('a loopback redirect of the accepted shape is followed', async () => {
    const to = `http://127.0.0.1:53111/relayhall-cli/callback?code=c0de&handoff=${HANDOFF_ID}`;
    serve(approveWith(to));
    await approveOnce();
    await screen.findByText(/Returning to your terminal/);
    expect(assign).toHaveBeenCalledWith(to);
  });

  test.each([
    ['another host', `https://elsewhere.example.test/relayhall-cli/callback?code=c0de&handoff=${HANDOFF_ID}`],
    ['localhost by name', `http://localhost:53111/relayhall-cli/callback?code=c0de&handoff=${HANDOFF_ID}`],
    ['another path', `http://127.0.0.1:53111/other?code=c0de&handoff=${HANDOFF_ID}`],
    ['another hand-off', 'http://127.0.0.1:53111/relayhall-cli/callback?code=c0de&handoff=00000000-0000-4000-8000-000000000000'],
  ])('a redirect to %s is never followed', async (_name, to) => {
    serve(approveWith(to));
    await approveOnce();
    await screen.findByText(/return address this page will not follow/);
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('the other renderers', () => {
  test('a bulk revoke shows the live dry-run list and the id-set hash before any step-up (section 6.2)', async () => {
    serve({
      [PAGE]: () => page(
        handoff({ act: 'grant.bulk_revoke', route: '/grants/bulk-revoke', request: { ids: [GRANT_A, GRANT_B], dryRun: false }, stepUp: { action: 'grant.bulk_revoke', targetId: 'grant-ids-v1:abc' } }),
        { status: 'found', renderer: 'grant-bulk-revoke', view: {
          idSetHash: 'grant-ids-v1:abc', wouldRollBack: false,
          results: [
            { id: GRANT_A, verdict: 'redundant', reason: 'covered', grant: { granteeId: CONNECTOR_ID, resourceType: 'task', resourceId: GRANT_B, verb: 'read' } },
            { id: GRANT_B, verdict: 'effective', reason: 'gives access', grant: { granteeId: CONNECTOR_ID, resourceType: 'project', resourceId: null, verb: 'write' } },
          ],
        } }),
    });
    const { container } = renderPage();
    const table = await screen.findByRole('table', { name: 'Every grant the program named' });
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    expect(within(table).getByText('Changes nobody’s access (will be revoked)')).toBeInTheDocument();
    expect(within(table).getByText('Still gives access (kept)')).toBeInTheDocument();
    expect(screen.getAllByText('grant-ids-v1:abc')).toHaveLength(2);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
    expect(await audit(container)).toBe('');
  });

  test('cs3: bulk revoke disables Approve and alerts when live idSetHash disagrees with stepUp.targetId', async () => {
    serve({
      [PAGE]: () => page(
        handoff({ act: 'grant.bulk_revoke', route: '/grants/bulk-revoke', request: { ids: [GRANT_A, GRANT_B], dryRun: false }, stepUp: { action: 'grant.bulk_revoke', targetId: 'grant-ids-v1:old' } }),
        { status: 'found', renderer: 'grant-bulk-revoke', view: {
          idSetHash: 'grant-ids-v1:new', wouldRollBack: false,
          results: [{ id: GRANT_A, verdict: 'redundant', reason: 'covered', grant: { granteeId: CONNECTOR_ID, resourceType: 'task', resourceId: GRANT_B, verb: 'read' } }],
        } }),
    });
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent(/grant-ids-v1:new vs grant-ids-v1:old/);
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });

  test('a registration needs the fingerprint confirmed in the browser, and the approval carries it (section 6.4)', async () => {
    serve({
      [PAGE]: () => page(
        handoff({ act: 'knowledge.source.register', route: '/knowledge-source-registrations', request: { bundle: { name: 'Notes' } }, stepUp: { action: 'knowledge.source.register', targetId: FINGERPRINT } }),
        { status: 'found', renderer: 'knowledge-source-registration', view: { bundle: { name: 'Notes' }, endpoint: 'https://notes.example.test', certificateSha256: FINGERPRINT, allowedNetworks: null, slug: null } }),
      [METHODS]: () => ({ status: 200, body: { methods: ['password'] } }),
      [APPROVE]: () => ({ status: 200, body: { success: true, state: 'approved', code: 'C0DE1234', redirectTo: null } }),
    });
    const user = userEvent.setup();
    const { container } = renderPage();
    const approve = await screen.findByRole('button', { name: 'Approve' });
    expect(approve).toBeDisabled();
    await user.type(screen.getByLabelText(/Type the fingerprint/), 'cd'.repeat(32));
    expect(approve).toBeDisabled();
    await user.clear(screen.getByLabelText(/Type the fingerprint/));
    await user.click(screen.getByRole('checkbox', { name: /they match/ }));
    expect(approve).toBeEnabled();
    expect(await audit(container)).toBe('');
    await user.click(approve);
    const dialog = await screen.findByRole('dialog');
    await user.type(await within(dialog).findByLabelText('Password'), 'pw');
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await screen.findByText('C0DE1234');
    const sent = calls.find((call) => `${call.method} ${call.url}` === APPROVE)!;
    expect(sent.body).toEqual({ password: 'pw', confirmation: 'checked', confirmedFingerprint: FINGERPRINT });
  });

  test('cs4: registration view renders schema, description, endpoints, bundle slug, descriptor, and pinned certificate indicator', async () => {
    serve({
      [PAGE]: () => page(
        handoff({ act: 'knowledge.source.register', route: '/knowledge-source-registrations', request: { bundle: { name: 'Notes' } }, stepUp: { action: 'knowledge.source.register', targetId: FINGERPRINT } }),
        {
          status: 'found',
          renderer: 'knowledge-source-registration',
          view: {
            bundle: {
              schema: 'rh.knowledge-source.registration/2',
              name: 'Team Wiki',
              slug: 'team-wiki',
              description: 'Private team handbook',
              endpoint: 'https://wiki.example.test/search',
              getEndpoint: 'https://wiki.example.test/get',
              writeEndpoint: 'https://wiki.example.test/write',
              descriptor: { name: 'Team Wiki', knowledgeSource: { protocolVersion: 2, compartmentMode: 'declared', categories: ['docs'] } },
              certificateSha256: FINGERPRINT,
              certificatePem: '-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----',
            },
            endpoint: 'https://wiki.example.test/search',
            certificateSha256: FINGERPRINT,
            allowedNetworks: ['192.0.2.0/24'],
            slug: 'wiki-custom',
          },
        },
      ),
    });
    renderPage();
    expect(await screen.findByText('Team Wiki')).toBeInTheDocument();
    expect(screen.getByText('rh.knowledge-source.registration/2')).toBeInTheDocument();
    expect(screen.getByText('Private team handbook')).toBeInTheDocument();
    expect(screen.getByText('https://wiki.example.test/get')).toBeInTheDocument();
    expect(screen.getByText('https://wiki.example.test/write')).toBeInTheDocument();
    expect(screen.getByText('team-wiki')).toBeInTheDocument();
    expect(screen.getByText(/Pinned certificate attached/)).toBeInTheDocument();
    expect(screen.getByText(/protocol v2/)).toBeInTheDocument();
    expect(screen.queryByText(/BEGIN CERTIFICATE/)).toBeNull();
  });

  test('the read hand-off is allowed without a step-up (C2b)', async () => {
    serve({
      [PAGE]: () => page(handoff({ kind: 'read', act: 'approvals.read', method: 'GET', route: '/approvals', request: null, bodyDigest: null, stepUp: null }), { status: 'found', renderer: 'approvals-read', view: {} }),
      [APPROVE]: () => ({ status: 200, body: { success: true, state: 'approved', code: 'READ0001', redirectTo: null } }),
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Allow reading' }));
    await screen.findByText('READ0001');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls.find((call) => `${call.method} ${call.url}` === APPROVE)!.body).toEqual({});
    expect(calls.some((call) => call.url.includes('/auth/step-up'))).toBe(false);
  });

  test('E703 / d15: credential approval on the CLI hand-off page states in plain words the real resulting scope set and transport pin', async () => {
    const credentialApproval = {
      ...grantApproval,
      kind: 'credential',
      requestedScopes: ['tasks:read', 'phases:write'],
      requestedRules: [],
      accessRequest: {
        ...grantApproval.accessRequest,
        requestedTransport: 'api',
        approvedTransport: null,
        credentialLabel: 'api script key',
      },
    };
    const credentialDecision = {
      target: { principalId: CONNECTOR_ID, handle: 'conn-terminal', kind: 'service', status: 'active' },
      liveCredentials: [{
        id: CREDENTIAL_ID, label: 'laptop key', keyId: 'Key123',
        scopes: ['tasks:read'], transport: 'mcp', expiresAt: null, requesting: true,
      }],
      requestedScopes: [
        { scope: 'tasks:read', heldByRequestingCredential: true, heldByAnyLiveCredential: true },
        { scope: 'phases:write', heldByRequestingCredential: false, heldByAnyLiveCredential: false },
      ],
      newScopes: ['phases:write'],
      requestedTransport: 'api',
      approvedTransport: null,
      effectiveTransport: 'api',
      scopeSource: 'account-role',
      label: 'api script key',
      effectiveAfterIssue: ['tasks:read'],
      inertScopes: [],
      deciderCap: { standing: 'root', delegable: ['tasks:read', 'phases:write'], within: ['tasks:read', 'phases:write'], exceeding: [] },
      collectExpiresAt: null,
      issuedCredentialId: null,
      previousCredentialStays: true,
    };
    serve({
      [PAGE]: () => page(
        handoff({ request: { editedScopes: ['tasks:read'], editedTransport: 'api' } }),
        { status: 'found', renderer: 'approval-decision', view: { approval: credentialApproval, decision: { credential: credentialDecision }, viewer: { isRoot: true } } },
      ),
    });
    renderPage();
    await screen.findByRole('heading', { name: 'What the new credential will hold' });
    expect(screen.getByText(/Real scope set in force when issued: tasks:read; transport pin: api/)).toBeInTheDocument();
  });

  test('Deny closes the request with an empty body', async () => {
    serve({
      [PAGE]: () => page(handoff(), approvalTarget(grantApproval)),
      [DENY]: () => ({ status: 200, body: { success: true, state: 'closed' } }),
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Deny' }));
    await screen.findByRole('heading', { name: 'Denied' });
    expect(calls.find((call) => `${call.method} ${call.url}` === DENY)!.body).toEqual({});
  });

  test('an approval that finds the target gone closes as not found', async () => {
    serve({
      [PAGE]: () => page(handoff(), approvalTarget(grantApproval)),
      [METHODS]: () => ({ status: 200, body: { methods: ['password'] } }),
      [APPROVE]: () => ({ status: 404, body: { code: 'HANDOFF_TARGET_NOT_FOUND' } }),
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(await within(dialog).findByLabelText('Password'), 'pw');
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { name: 'Closed' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('the route matches only the spelling nginx serves with DENY (section 9.2)', () => {
  test.each(['CLI-HANDOFF', 'Cli-Handoff', 'cli-Handoff'])('/%s/<id> does not render the confirmation page', async (spelling) => {
    serve({ [PAGE]: () => page(handoff(), approvalTarget(grantApproval)) });
    renderPage(`/${spelling}/${HANDOFF_ID}`);
    await screen.findByText('Not this page');
    expect(screen.queryByRole('heading', { name: 'Confirm a request from your terminal' })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  test('the exact lower-case spelling renders it', async () => {
    serve({ [PAGE]: () => page(handoff(), approvalTarget(grantApproval)) });
    renderPage();
    await screen.findByRole('heading', { name: 'Confirm a request from your terminal' });
  });

  test('the app mounts the page through that case-sensitive route, and nowhere else', () => {
    const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../App.tsx'), 'utf-8')
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
    const mounts = [...app.matchAll(/<Route\b([^>]*?)element=\{<CliHandoffPage \/>\}/g)].map((m) => m[1].trim());
    expect(mounts).toEqual(['{...CLI_HANDOFF_ROUTE}']);
    expect(CLI_HANDOFF_ROUTE).toEqual({ path: '/cli-handoff/:id', caseSensitive: true });
  });
});
