// @vitest-environment jsdom
/**
 * Card 08792425 (member N6, the core half of two-way registration): the
 * Services page panel. The board is a double here (authenticatedFetch); the
 * live backend suite knowledgeSourceRegistrationLive measures the routes these
 * call, and the board decides every act again.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { KnowledgeSourceRegistrationPanel } from './KnowledgeSourceRegistrationPanel';
import { displayFingerprint, normalizeFingerprint, previewBundle } from '../../utils/knowledgeSourceRegistrationApi';

const calls = vi.hoisted(() => ({ list: [] as Array<{ url: string; init?: RequestInit }>, routes: {} as Record<string, () => Response> }));
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (url: string, init?: RequestInit) => {
    calls.list.push({ url, init });
    const method = init?.method ?? 'GET';
    const handler = calls.routes[`${method} ${url}`];
    return handler ? handler() : new Response(JSON.stringify({ code: 'NOT_STUBBED' }), { status: 500 });
  }),
}));
vi.mock('../access/StepUpDialog', () => ({
  StepUpDialog: ({ action, targetId, onToken }: any) => <button onClick={() => onToken('rhsu_test_token')}>Confirm {action} {targetId}</button>,
}));

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });
const LIST = 'GET /api/knowledge-source-registrations';
const FINGERPRINT = '0123456789abcdef'.repeat(4);
const SERVICE_ID = '11111111-2222-4333-8444-555555555555';
const BUNDLE = {
  schema: 'rh.knowledge-source.registration/1', name: 'Team knowledge', endpoint: 'https://knowledge.example.org/knowledge/search',
  descriptor: { options: [], knowledgeSource: { classes: [{ key: 'notes', content: 'docs' }], compartments: [], protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['note'] } },
  certificateSha256: displayFingerprint(FINGERPRINT),
};

function state(resolves: boolean) {
  return {
    schemaVersion: 'rh.knowledge-source.registration-state/1',
    service: { id: SERVICE_ID, slug: 'team-knowledge', name: 'Team knowledge', status: 'published', currentDescriptorVersion: 1 },
    endpoints: { query: BUNDLE.endpoint, get: null, write: null, allowedNetworks: [] },
    fingerprint: { sha256: FINGERPRINT, display: displayFingerprint(FINGERPRINT), confirmation: 'checked', confirmedBy: 'p1', confirmedAt: '2026-10-21T12:00:00.000Z' },
    channel: {
      credentialReference: 'knowledge-source/team-knowledge', environmentVariable: 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS',
      resolves, dial: resolves ? 'ready' : 'refused', refusal: resolves ? null : 'unavailable:transport',
    },
    operatorSteps: [
      { id: 'place-channel-bearer', done: resolves, text: 'On the core host, as root: add an entry named "knowledge-source/team-knowledge" to the JSON in RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS.' },
      { id: 'restart-core', done: resolves, text: 'Restart the core so it reads the new environment.' },
    ],
    lifecycleExport: { configured: false, keyRecorded: false },
    assertionKeysConfigured: true,
    grantsForApproval: {
      scope: 'knowledge-contents:read', targetType: 'grant.rows', decidedOn: '/approvals',
      change: { rules: [{ resourceType: 'service', selectorForm: 'exact', selectorIds: [SERVICE_ID], verbs: ['read'] }] },
    },
  };
}
const RETURN_BUNDLE = {
  schema: 'rh.knowledge-source.return/1', serviceId: SERVICE_ID, audience: SERVICE_ID, issuer: 'https://board.example.org',
  certificateSha256: FINGERPRINT, credentialReference: 'knowledge-source/team-knowledge',
  assertionKeys: { keys: [{ kty: 'OKP', crv: 'Ed25519', x: 'abc', kid: 'k1', alg: 'EdDSA', use: 'sig' }] }, lifecycleKey: null,
};

function renderPanel() {
  return render(<MemoryRouter><KnowledgeSourceRegistrationPanel /></MemoryRouter>);
}

beforeEach(() => { calls.list = []; calls.routes = {}; });
afterEach(cleanup);

test('the fingerprint helpers normalize what an installer prints and read a pasted bundle', () => {
  expect(normalizeFingerprint(displayFingerprint(FINGERPRINT))).toBe(FINGERPRINT);
  expect(normalizeFingerprint(`SHA256 Fingerprint=${displayFingerprint(FINGERPRINT)}`)).toBe(FINGERPRINT);
  expect(normalizeFingerprint('nope')).toBeNull();
  expect(previewBundle('{')).toEqual({ ok: false, message: expect.stringContaining('not valid JSON') });
  expect(previewBundle(JSON.stringify({ ...BUNDLE, schema: 'other' }))).toMatchObject({ ok: false });
  expect(previewBundle(JSON.stringify(BUNDLE))).toMatchObject({ ok: true, preview: { fingerprint: FINGERPRINT, protocolVersion: 2, name: 'Team knowledge' } });
});

test('a session the board refuses is told who may register and is offered no form', async () => {
  calls.routes[LIST] = json({ code: 'KNOWLEDGE_SOURCE_REGISTER_REQUIRES_ADMINISTRATOR', message: 'no' }, 403);
  renderPanel();
  expect(await screen.findByText(/for root or an administrator/)).toBeInTheDocument();
  expect(screen.queryByLabelText(/Registration bundle/)).toBeNull();
});

test('registering: the fingerprint is shown, must be ticked, and the step-up is bound to (knowledge.source.register, the fingerprint)', async () => {
  let registered = false;
  calls.routes[LIST] = () => json({ success: true, registrations: registered ? [state(false)] : [] })();
  calls.routes['POST /api/knowledge-source-registrations'] = () => {
    registered = true;
    return json({ success: true, registration: state(false), returnBundle: RETURN_BUNDLE }, 201)();
  };
  renderPanel();
  expect(await screen.findByText('No knowledge source has been registered from a bundle yet.')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText(/Registration bundle/), { target: { value: '{"broken"' } });
  expect(screen.getByRole('alert')).toHaveTextContent('not valid JSON');

  fireEvent.change(screen.getByLabelText(/Registration bundle/), { target: { value: JSON.stringify(BUNDLE) } });
  expect(screen.getByText(displayFingerprint(FINGERPRINT))).toBeInTheDocument();
  const register = screen.getByRole('button', { name: 'Register' });
  expect(register).toBeDisabled();
  fireEvent.change(screen.getByLabelText(/Allowed networks/), { target: { value: '100.64.0.0/24, 100.64.1.0/24' } });
  fireEvent.click(screen.getByLabelText(/I compared this fingerprint/));
  expect(register).toBeEnabled();
  fireEvent.click(register);
  fireEvent.click(await screen.findByRole('button', { name: `Confirm knowledge.source.register ${FINGERPRINT}` }));

  await screen.findByText(/Team knowledge is registered/);
  const post = calls.list.find((entry) => entry.init?.method === 'POST')!;
  expect(JSON.parse(String(post.init!.body))).toEqual({
    bundle: BUNDLE, confirmedFingerprint: FINGERPRINT, confirmation: 'checked',
    allowedNetworks: ['100.64.0.0/24', '100.64.1.0/24'], stepUpToken: 'rhsu_test_token',
  });

  // The registered source, honestly: waiting for the operator, by name, never a value.
  const card = await screen.findByRole('article', { name: 'Team knowledge' });
  expect(within(card).getByText(/Waiting for the operator/)).toBeInTheDocument();
  expect(within(card).getByText('unavailable:transport')).toBeInTheDocument();
  expect(within(card).getByText(/add an entry named "knowledge-source\/team-knowledge"/)).toBeInTheDocument();
  expect(within(card).getByText(/does not pin it/)).toBeInTheDocument();
  // The read grant is made on Access grants (root-only). No change-request
  // button on this page: the board tells root ALREADY_HELD for that filing and
  // lets an operator file it (the live backend suite pins both).
  expect(within(card).getByRole('link', { name: 'Access grants' })).toHaveAttribute('href', '/admin/access');
  expect(within(card).getByText(/An operator cannot make it there/)).toBeInTheDocument();
  expect(within(card).queryByRole('button', { name: 'Request a change' })).toBeNull();
});

test('a changed fingerprint clears the tick: confirming one certificate never confirms another', async () => {
  calls.routes[LIST] = json({ success: true, registrations: [] });
  renderPanel();
  const box = await screen.findByLabelText(/Registration bundle/);
  fireEvent.change(box, { target: { value: JSON.stringify(BUNDLE) } });
  fireEvent.click(screen.getByLabelText(/I compared this fingerprint/));
  expect(screen.getByRole('button', { name: 'Register' })).toBeEnabled();
  fireEvent.change(box, { target: { value: JSON.stringify({ ...BUNDLE, certificateSha256: 'ff'.repeat(32) }) } });
  await waitFor(() => expect(screen.getByLabelText(/I compared this fingerprint/)).not.toBeChecked());
  expect(screen.getByRole('button', { name: 'Register' })).toBeDisabled();
});

test('a refusal is shown by its code and its own sentence', async () => {
  calls.routes[LIST] = json({ success: true, registrations: [] });
  calls.routes['POST /api/knowledge-source-registrations'] = json({ code: 'REGISTRATION_ENDPOINT_TAKEN', message: 'A registered knowledge source already uses this endpoint' }, 409);
  renderPanel();
  fireEvent.change(await screen.findByLabelText(/Registration bundle/), { target: { value: JSON.stringify(BUNDLE) } });
  fireEvent.click(screen.getByLabelText(/I compared this fingerprint/));
  fireEvent.click(screen.getByRole('button', { name: 'Register' }));
  fireEvent.click(await screen.findByRole('button', { name: `Confirm knowledge.source.register ${FINGERPRINT}` }));
  expect(await screen.findByText(/Refused \(REGISTRATION_ENDPOINT_TAKEN\): A registered knowledge source already uses this endpoint/)).toBeInTheDocument();
});

test('the return bundle is read from the board and copied; a resolved reference never claims a connection', async () => {
  const writeText = vi.fn(async (_text: string) => undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  calls.routes[LIST] = json({ success: true, registrations: [state(true)] });
  calls.routes[`GET /api/knowledge-source-registrations/${SERVICE_ID}/return-bundle`] = json(RETURN_BUNDLE);
  renderPanel();
  const card = await screen.findByRole('article', { name: 'Team knowledge' });
  expect(within(card).getByText('Channel credential in place.')).toBeInTheDocument();
  expect(within(card).queryByText(/Connected/)).toBeNull();
  expect(within(card).getByText(/must chain to a public certificate authority/)).toBeInTheDocument();
  expect(within(card).getByText(/not yet a successful connection/)).toBeInTheDocument();
  expect(within(card).queryByText(/Waiting for the operator/)).toBeNull();
  fireEvent.click(within(card).getByRole('button', { name: 'Copy the return bundle' }));
  await screen.findByText(/Return bundle copied/);
  expect(JSON.parse(writeText.mock.calls[0][0])).toEqual(RETURN_BUNDLE);
});

// ── D1-d (owner ruling E500): format /2, the pinned trust and "Replace endpoint certificate" ──

const NEW_FINGERPRINT = 'fedcba9876543210'.repeat(4);
const PEM = '-----BEGIN CERTIFICATE-----\nMIIBinvented\n-----END CERTIFICATE-----\n';
function pinnedState(sha = FINGERPRINT) {
  return {
    ...state(true),
    trust: {
      mode: 'pinned',
      certificate: {
        sha256: sha, display: displayFingerprint(sha), notBefore: '2026-10-30T10:00:00.000Z', notAfter: '2028-10-30T10:00:00.000Z',
        current: true, subject: 'CN=relaybrain-gateway', subjectAltName: 'DNS:relaybrain-gateway', pem: PEM,
      },
      replace: { method: 'POST', path: `/knowledge-source-registrations/${SERVICE_ID}/endpoint-certificate`, stepUpAction: 'knowledge.source.certificate_replace', stepUpTarget: 'the new certificate fingerprint' },
    },
  };
}

test('a version 2 bundle is read as pinned; one without its certificate is refused before anything is sent', () => {
  const v2 = { ...BUNDLE, schema: 'rh.knowledge-source.registration/2', certificatePem: PEM };
  expect(previewBundle(JSON.stringify(v2))).toMatchObject({ ok: true, preview: { pinned: true, fingerprint: FINGERPRINT } });
  expect(previewBundle(JSON.stringify(BUNDLE))).toMatchObject({ ok: true, preview: { pinned: false } });
  const { certificatePem: _dropped, ...withoutPem } = v2;
  expect(previewBundle(JSON.stringify(withoutPem))).toEqual({ ok: false, message: expect.stringContaining('no endpoint certificate') });
});

test('a pinned source shows its one certificate and no default-store warning; a default one offers no replacement', async () => {
  calls.routes[LIST] = json({ success: true, registrations: [pinnedState(), { ...state(true), id: 'x', trust: { mode: 'default', certificate: null, replace: null } }] });
  renderPanel();
  const cards = await screen.findAllByRole('article', { name: 'Team knowledge' });
  const [pinned, unpinned] = cards;
  expect(within(pinned).getByText('Pinned to one certificate')).toBeInTheDocument();
  expect(within(pinned).getAllByText(displayFingerprint(FINGERPRINT)).length).toBeGreaterThan(0);
  expect(within(pinned).getByText(/2028-10-30 10:00 UTC/)).toBeInTheDocument();
  expect(within(pinned).queryByText(/must chain to a public certificate authority/)).toBeNull();
  expect(within(pinned).getByRole('button', { name: 'Replace endpoint certificate' })).toBeInTheDocument();
  expect(within(unpinned).getByText('Default trust store')).toBeInTheDocument();
  expect(within(unpinned).queryByRole('button', { name: 'Replace endpoint certificate' })).toBeNull();
});

test('replacing the certificate: the typed fingerprint is the step-up target and the board decides', async () => {
  let replaced = false;
  calls.routes[LIST] = () => json({ success: true, registrations: [pinnedState(replaced ? NEW_FINGERPRINT : FINGERPRINT)] })();
  const REPLACE_URL = `POST /api/knowledge-source-registrations/${SERVICE_ID}/endpoint-certificate`;
  calls.routes[REPLACE_URL] = () => { replaced = true; return json({ success: true, registration: pinnedState(NEW_FINGERPRINT) })(); };
  renderPanel();
  const card = await screen.findByRole('article', { name: 'Team knowledge' });
  fireEvent.click(within(card).getByRole('button', { name: 'Replace endpoint certificate' }));
  const submit = within(card).getByRole('button', { name: 'Replace certificate' });
  expect(submit).toBeDisabled();
  fireEvent.change(within(card).getByLabelText(/New certificate/), { target: { value: PEM } });
  fireEvent.change(within(card).getByLabelText(/Its fingerprint/), { target: { value: 'not-a-fingerprint' } });
  expect(within(card).getByRole('alert')).toHaveTextContent('not a sha256 fingerprint');
  expect(submit).toBeDisabled();
  fireEvent.change(within(card).getByLabelText(/Its fingerprint/), { target: { value: displayFingerprint(NEW_FINGERPRINT) } });
  expect(submit).toBeEnabled();
  fireEvent.click(submit);
  fireEvent.click(await screen.findByRole('button', { name: `Confirm knowledge.source.certificate_replace ${NEW_FINGERPRINT}` }));
  await screen.findByText(/now trusts the new certificate of Team knowledge/);
  const post = calls.list.find((entry) => entry.init?.method === 'POST')!;
  expect(post.url).toBe(`/api/knowledge-source-registrations/${SERVICE_ID}/endpoint-certificate`);
  expect(JSON.parse(String(post.init!.body))).toEqual({
    certificatePem: PEM, confirmedFingerprint: NEW_FINGERPRINT, confirmation: 'typed', expectedCurrentSha256: FINGERPRINT, stepUpToken: 'rhsu_test_token',
  });
  await waitFor(() => expect(screen.getAllByText(displayFingerprint(NEW_FINGERPRINT)).length).toBeGreaterThan(0));
});

test('a refused replacement is shown by its code, and the pin shown is unchanged', async () => {
  calls.routes[LIST] = json({ success: true, registrations: [pinnedState()] });
  calls.routes[`POST /api/knowledge-source-registrations/${SERVICE_ID}/endpoint-certificate`] = json({ code: 'REGISTRATION_CERTIFICATE_FINGERPRINT_MISMATCH', message: 'this is not the certificate the installer printed' }, 422);
  renderPanel();
  const card = await screen.findByRole('article', { name: 'Team knowledge' });
  fireEvent.click(within(card).getByRole('button', { name: 'Replace endpoint certificate' }));
  fireEvent.change(within(card).getByLabelText(/New certificate/), { target: { value: PEM } });
  fireEvent.change(within(card).getByLabelText(/Its fingerprint/), { target: { value: NEW_FINGERPRINT } });
  fireEvent.click(within(card).getByRole('button', { name: 'Replace certificate' }));
  fireEvent.click(await screen.findByRole('button', { name: `Confirm knowledge.source.certificate_replace ${NEW_FINGERPRINT}` }));
  expect(await screen.findByText(/Refused \(REGISTRATION_CERTIFICATE_FINGERPRINT_MISMATCH\)/)).toBeInTheDocument();
  expect(within(card).getAllByText(displayFingerprint(FINGERPRINT)).length).toBeGreaterThan(0);
});

test('KA-4 part C: the request a registration answers is prefilled from the drawer link, sent as fulfils, and its closing is said', async () => {
  const NOTICE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  window.history.pushState({}, '', `/settings/services?fulfils=${NOTICE}`);
  try {
    calls.routes[LIST] = json({ success: true, registrations: [] });
    calls.routes['POST /api/knowledge-source-registrations'] = json({ success: true, registration: state(false), returnBundle: RETURN_BUNDLE,
      fulfils: { approvalId: NOTICE, closed: true } }, 201);
    renderPanel();
    await screen.findByText('No knowledge source has been registered from a bundle yet.');
    fireEvent.change(screen.getByLabelText(/Registration bundle/), { target: { value: JSON.stringify(BUNDLE) } });
    expect(screen.getByLabelText(/^Answers request/)).toHaveValue(NOTICE);
    fireEvent.change(screen.getByLabelText(/^Answers request/), { target: { value: 'not-an-id' } });
    fireEvent.click(screen.getByLabelText(/I compared this fingerprint/));
    expect(screen.getByRole('button', { name: 'Register' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/^Answers request/), { target: { value: NOTICE } });
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    fireEvent.click(await screen.findByRole('button', { name: `Confirm knowledge.source.register ${FINGERPRINT}` }));
    await screen.findByText(/The request for a new source it answers is now fulfilled/);
    const post = calls.list.find((entry) => entry.init?.method === 'POST')!;
    expect(JSON.parse(String(post.init!.body))).toEqual(expect.objectContaining({ fulfils: NOTICE }));
  } finally {
    window.history.pushState({}, '', '/');
  }
});

// ── Owner ruling E543: the built-in default knowledge connector banner ──
const step = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `Step ${id}`, plane: 'host', command: `cmd-${id}`, done: false, hostOnly: false, ...extra,
});
const connector = (status: string, steps = [
  step('install-init-and-clock-soak'), step('register-bundle'), step('core-exporter-and-bearer'),
  step('apply-return-bundle-and-lifecycle-soak', { hostOnly: true }), step('verify-readiness', { hostOnly: true }), step('grant-read-access'),
], extra: Record<string, unknown> = {}) => ({
  slug: 'relaybrain', name: 'RelayBrain', builtInDefault: true, defaultProfile: 'solo-compose', pluginName: 'relaybrain',
  credentialReference: 'knowledge-source/relaybrain', status, serviceId: null, origin: 'unregistered', credentialEntryConflict: false,
  setupSteps: steps, ...extra,
});
const banner = () => screen.findByTestId('ksr-default-connector-banner');

test('a fresh install: the banner shows the status, six steps with no tick on the host-only two, and Use RelayBrain defaults fills in the slug only', async () => {
  calls.routes[LIST] = json({ success: true, defaultConnector: connector('available'), registrations: [] });
  calls.routes['POST /api/knowledge-source-registrations'] = json({ success: true, registration: state(false), returnBundle: RETURN_BUNDLE }, 201);
  renderPanel();
  const box = await banner();
  expect(within(box).getByRole('heading', { name: 'Default knowledge connector — RelayBrain (relaybrain)' })).toBeInTheDocument();
  expect(within(box).getByText('Available to set up')).toBeInTheDocument();
  const steps = within(box).getAllByRole('listitem');
  expect(steps).toHaveLength(6);
  expect(steps.map((li) => li.getAttribute('data-step'))).toEqual(['to-do', 'to-do', 'to-do', 'host-only', 'host-only', 'to-do']);
  expect(steps.filter((li) => (li.textContent ?? '').includes('(confirm on the RelayBrain host)'))).toHaveLength(2);
  fireEvent.click(within(box).getByRole('button', { name: 'Use RelayBrain defaults (slug: relaybrain)' }));
  fireEvent.change(screen.getByLabelText(/Registration bundle/), { target: { value: JSON.stringify(BUNDLE) } });
  expect(screen.getByLabelText(/^Slug/)).toHaveValue('relaybrain');
  // Nothing else is filled in: the allowed network, the tick and the step-up stay the administrator's.
  expect(screen.getByLabelText(/Allowed networks/)).toHaveValue('');
  expect(screen.getByLabelText(/I compared this fingerprint/)).not.toBeChecked();
  expect(screen.getByRole('button', { name: 'Register' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText(/I compared this fingerprint/));
  fireEvent.click(screen.getByRole('button', { name: 'Register' }));
  fireEvent.click(await screen.findByRole('button', { name: `Confirm knowledge.source.register ${FINGERPRINT}` }));
  await screen.findByText(/Team knowledge is registered/);
  const post = calls.list.find((entry) => entry.init?.method === 'POST')!;
  expect(JSON.parse(String(post.init!.body))).toEqual({
    bundle: BUNDLE, confirmedFingerprint: FINGERPRINT, confirmation: 'checked', stepUpToken: 'rhsu_test_token', slug: 'relaybrain',
  });
});

test('without the defaults button or the query parameter no slug is sent: the board uses the bundle\'s', async () => {
  calls.routes[LIST] = json({ success: true, defaultConnector: connector('available'), registrations: [] });
  renderPanel();
  await banner();
  fireEvent.change(screen.getByLabelText(/Registration bundle/), { target: { value: JSON.stringify(BUNDLE) } });
  expect(screen.getByLabelText(/^Slug/)).toHaveValue('');
});

test('?connector=relaybrain pre-fills the slug', async () => {
  window.history.pushState({}, '', '/settings/services?connector=relaybrain');
  try {
    calls.routes[LIST] = json({ success: true, defaultConnector: connector('available'), registrations: [] });
    renderPanel();
    await banner();
    fireEvent.change(screen.getByLabelText(/Registration bundle/), { target: { value: JSON.stringify(BUNDLE) } });
    expect(screen.getByLabelText(/^Slug/)).toHaveValue('relaybrain');
  } finally {
    window.history.pushState({}, '', '/');
  }
});

test.each([
  ['registered-pending-operator', 'Registered — operator steps pending'],
  ['core-side-ready', 'Core side ready'],
  ['by-hand', 'Registered by hand'],
])('once registered (%s): the status pill, ticks only where the core saw the step, and no defaults button', async (status, pill) => {
  const steps = [step('install-init-and-clock-soak', { done: true }), step('register-bundle', { done: true }), step('core-exporter-and-bearer'),
    step('apply-return-bundle-and-lifecycle-soak', { hostOnly: true, done: true }), step('verify-readiness', { hostOnly: true }), step('grant-read-access')];
  calls.routes[LIST] = json({ success: true, defaultConnector: connector(status, steps), registrations: [] });
  renderPanel();
  const box = await banner();
  expect(within(box).getByText(pill)).toBeInTheDocument();
  const items = within(box).getAllByRole('listitem');
  expect(items.map((li) => li.getAttribute('data-step'))).toEqual(['done', 'done', 'to-do', 'host-only', 'host-only', 'to-do']);
  // A host-only step is never ticked, whatever the answer says.
  expect(items[3].textContent).toContain('(confirm on the RelayBrain host)');
  expect(items[3].textContent).not.toContain('(done)');
  expect(within(box).queryByRole('button', { name: /Use RelayBrain defaults/ })).toBeNull();
});

// ── E1186: a working Service registered by hand before registration bundles existed ──
test('legacy-registered and working: the real state, the plain line, notes on the steps, and no defaults button', async () => {
  const steps = [step('install-init-and-clock-soak', { done: true }),
    step('register-bundle', { done: true, note: 'Registered by hand before registration bundles existed. Do not register it again.' }),
    step('core-exporter-and-bearer', { done: true }),
    step('apply-return-bundle-and-lifecycle-soak', { done: true, note: 'Registered by hand: there is no return bundle to import.' }),
    step('verify-readiness', { done: true }), step('grant-read-access', { done: true })];
  calls.routes[LIST] = json({ success: true, registrations: [], defaultConnector: connector('by-hand', steps, {
    serviceId: 'c7cebcd6-76ac-42bd-b807-81fc5780a489', origin: 'by-hand',
    legacySource: { registeredBeforeBundles: true, recognisedBy: 'legacy-name', serviceSlug: 'relaybrain-example', serviceName: 'RelayBrain Example',
      working: true, lastGoodRenewalAt: '2026-11-30T09:00:00.000Z', lastReachedAt: '2026-11-30T08:59:00.000Z',
      summary: 'RelayBrain Example (relaybrain-example) was registered by hand before registration bundles existed and is working.' },
  }) });
  renderPanel();
  const box = await banner();
  expect(within(box).getByText('Registered by hand — working')).toBeInTheDocument();
  expect(within(box).queryByText('Available to set up')).toBeNull();
  expect(within(box).getByTestId('ksr-default-legacy')).toHaveTextContent('RelayBrain Example (relaybrain-example) was registered by hand before registration bundles existed and is working.');
  const items = within(box).getAllByRole('listitem');
  expect(items.map((li) => li.getAttribute('data-step'))).toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
  expect(items[1].textContent).toContain('Do not register it again.');
  expect(within(box).queryByRole('button', { name: /Use RelayBrain defaults/ })).toBeNull();
  expect(screen.getByText(/No knowledge source has been registered from a bundle yet\. RelayBrain Example \(relaybrain-example\) was registered by hand before registration bundles existed/)).toBeInTheDocument();
});

test('legacy-registered but not seen working: the plain status and line, no false ticks', async () => {
  const steps = [step('install-init-and-clock-soak', { done: true }), step('register-bundle', { done: true }), step('core-exporter-and-bearer'),
    step('apply-return-bundle-and-lifecycle-soak', { hostOnly: true }), step('verify-readiness', { hostOnly: true }), step('grant-read-access')];
  calls.routes[LIST] = json({ success: true, registrations: [], defaultConnector: connector('by-hand', steps, {
    legacySource: { registeredBeforeBundles: true, recognisedBy: 'legacy-name', serviceSlug: 'relaybrain-example', serviceName: 'RelayBrain Example',
      working: false, lastGoodRenewalAt: null, lastReachedAt: null, summary: 'RelayBrain Example (relaybrain-example) was registered by hand; not seen working yet.' },
  }) });
  renderPanel();
  const box = await banner();
  expect(within(box).getByText('Registered by hand')).toBeInTheDocument();
  expect(within(box).getAllByRole('listitem').map((li) => li.getAttribute('data-step'))).toEqual(['done', 'done', 'to-do', 'host-only', 'host-only', 'to-do']);
});

test('nothing registered: no legacy line, the empty note as before', async () => {
  calls.routes[LIST] = json({ success: true, defaultConnector: connector('available'), registrations: [] });
  renderPanel();
  const box = await banner();
  expect(within(box).queryByTestId('ksr-default-legacy')).toBeNull();
  expect(screen.getByText('No knowledge source has been registered from a bundle yet.')).toBeInTheDocument();
});

test('an entry placed before registration is a warning, not progress', async () => {
  calls.routes[LIST] = json({ success: true, defaultConnector: connector('available', undefined, { credentialEntryConflict: true }), registrations: [] });
  renderPanel();
  const box = await banner();
  expect(within(box).getByRole('alert')).toHaveTextContent('An entry named knowledge-source/relaybrain is already in RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS');
});

test('no description in the answer: no banner, the panel as before', async () => {
  calls.routes[LIST] = json({ success: true, registrations: [] });
  renderPanel();
  await screen.findByText('No knowledge source has been registered from a bundle yet.');
  expect(screen.queryByTestId('ksr-default-connector-banner')).toBeNull();
});
