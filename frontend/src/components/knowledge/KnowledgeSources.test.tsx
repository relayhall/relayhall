// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { vi, test, expect, afterEach, beforeEach } from 'vitest';
import { KnowledgeSources } from './KnowledgeSources';
import { pluginSettingsLink } from './knowledgeSources';
import { authenticatedFetch } from '../../utils/auth';
import type { PluginInfo } from '../../types/plugin';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const pluginsHolder: { plugins: PluginInfo[] } = { plugins: [] };
vi.mock('../../contexts/PluginContext', () => ({ usePlugins: () => ({ plugins: pluginsHolder.plugins }) }));
// The Request-a-change dialog reads who is signed in; its own suites measure it.
vi.mock('../../hooks/usePrincipals', () => ({ useMyPrincipal: () => ({ me: null, scopes: [] }), usePrincipals: () => ({ principals: [] }) }));

const HAND = 'a1111111-1111-4111-8111-111111111111';
const REGISTERED = 'b2222222-2222-4222-8222-222222222222';
const BOARD = 'c3333333-3333-4333-8333-333333333333';
const SECRET = ['seeded', 'channel', 'bearer', 'value'].join('-');

const adminSource = (id: string, slug: string, extra: Record<string, unknown> = {}) => ({
  id, slug, name: `Source ${slug}`, description: `About ${slug}`, inProcess: false, registrationOrigin: 'by-hand', builtInDefault: slug === 'relaybrain',
  protocolVersion: 2, compartmentMode: 'dynamic-opaque', categories: ['note'], classes: [], compartments: [], confirmedByLabel: null as string | null,
  ownerPlane: {
    queryEndpoint: `https://${slug}.example.org/knowledge/search`, getEndpoint: null, writeEndpoint: null,
    credentialReference: `knowledge-source/${slug}`, credentialResolves: true, claimsMode: 'asserted', subjectMode: 'pairwise',
    relevantGroups: [], allowedNetworks: [],
  },
  registration: null,
  ...extra,
});
const REGISTRATION = {
  fingerprint: { display: 'AB:CD:EF', confirmation: 'checked', confirmedAt: '2026-10-20T08:00:00.000Z' },
  channel: { resolves: false },
  operatorSteps: [{ id: 'place-channel-bearer', done: false, text: 'x' }, { id: 'restart-core', done: false, text: 'y' }],
  lifecycleExport: { configured: true, keyRecorded: false },
};
const zero = { searches: 0, gets: 0, lastAt: null };
const status = (audience: 'estate' | 'own', extra: Record<string, unknown> = {}) => ({
  success: true, schemaVersion: 'rh.knowledge-source.status/1', sourceId: HAND, audience, windowDays: 7,
  windowStart: '2026-10-18T00:00:00.000Z', recordedBy: 'As recorded by the core; a search whose audit write failed is not counted.',
  reached: zero, sourceFailure: zero, refusedForCaller: zero, ...extra,
});

const step = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, title, plane: 'host', command: `${id} --estate <estate>`, done: false, hostOnly: false, note: null, ...extra,
});
/** The built-in default connector's description, as the core sends it (E543). */
const connector = (extra: Record<string, unknown> = {}) => ({
  slug: 'relaybrain', name: 'RelayBrain', builtInDefault: true, defaultProfile: 'solo-compose', pluginName: 'relaybrain',
  credentialReference: 'knowledge-source/relaybrain',
  defaultEndpoints: { queryEndpoint: 'https://relaybrain-gateway:8443/knowledge/search', getEndpoint: 'https://relaybrain-gateway:8443/knowledge/get', writeEndpoint: null },
  status: 'available', serviceId: null, origin: 'unregistered', trustMode: null, pinnedCertificate: null,
  credentialResolves: false, credentialEntryConflict: false, lifecycleExport: { configured: false, keyRecorded: false }, legacySource: null,
  setupSteps: [
    step('install-init-and-clock-soak', 'Install RelayBrain and run the clock soak'),
    step('register-bundle', 'Print the registration bundle and register it', { plane: 'dashboard-or-cli' }),
    step('core-exporter-and-bearer', 'Set up the lifecycle exporter and place the channel bearer'),
    step('apply-return-bundle-and-lifecycle-soak', 'Import the return bundle and run the lifecycle soak', { hostOnly: true }),
    step('verify-readiness', 'Verify readiness', { hostOnly: true }),
    step('grant-read-access', 'Grant read access', { plane: 'dashboard-or-cli' }),
  ],
  ...extra,
});
const administration = (sources: unknown[], defaultConnector: unknown = connector()) => ({
  success: true, schemaVersion: 'rh.knowledge-source.administration/1', defaultConnector, sources,
});

type Answer = { status: number; body?: unknown } | 'throw';
function serve(routes: { admin?: Answer; sources?: Answer; status?: (id: string) => Answer; projects?: Answer }) {
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    const pick = (answer: Answer | undefined): Response => {
      if (answer === 'throw') throw new Error('offline');
      const a = answer ?? { status: 500 };
      return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => a.body } as Response;
    };
    if (url.endsWith('/knowledge-source-administration')) return pick(routes.admin);
    if (url.endsWith('/knowledge-sources')) return pick(routes.sources);
    if (url.endsWith('/projects')) return pick(routes.projects ?? { status: 200, body: { projects: [] } });
    const m = url.match(/\/knowledge-source-status\/([^/?]+)$/);
    if (m) return pick(routes.status ? routes.status(decodeURIComponent(m[1])) : { status: 404 });
    throw new Error('unexpected read ' + url);
  });
}
const view = () => render(<MemoryRouter><KnowledgeSources /></MemoryRouter>);
const urls = () => vi.mocked(authenticatedFetch).mock.calls.map(([u]) => String(u));

beforeEach(() => { pluginsHolder.plugins = []; });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

// The stand-ins above are built from the key lists the live backend suite pins (knowledgeSourcePagesLive, "(F) the wire shape"):
// a key added, renamed or dropped there must be added, renamed or dropped here, or this test goes red. The registration state
// is a larger real object than the page reads, so its stand-in may carry a SUBSET of the real keys and no key the real one lacks.
const REAL_SOURCE_KEYS = [
  'builtInDefault', 'categories', 'classes', 'compartmentMode', 'compartments', 'confirmedByLabel', 'description', 'id',
  'inProcess', 'name', 'ownerPlane', 'protocolVersion', 'registration', 'registrationOrigin', 'slug',
];
// E543: the administration envelope and its built-in default connector description (the live suite's "(D)" block).
const REAL_ADMINISTRATION_KEYS = ['defaultConnector', 'schemaVersion', 'sources', 'success'];
const REAL_DEFAULT_CONNECTOR_KEYS = [
  'builtInDefault', 'credentialEntryConflict', 'credentialReference', 'credentialResolves', 'defaultEndpoints', 'defaultProfile',
  'legacySource', 'lifecycleExport', 'name', 'origin', 'pinnedCertificate', 'pluginName', 'serviceId', 'setupSteps', 'slug', 'status', 'trustMode', // legacySource: E1186
];
const REAL_SETUP_STEP_KEYS = ['command', 'done', 'hostOnly', 'id', 'note', 'plane', 'title'];
const REAL_OWNER_PLANE_KEYS = [
  'allowedNetworks', 'claimsMode', 'credentialReference', 'credentialResolves', 'getEndpoint', 'queryEndpoint', 'relevantGroups',
  'subjectMode', 'writeEndpoint',
];
const REAL_REGISTRATION_KEYS = [
  'assertionKeysConfigured', 'channel', 'endpoints', 'fingerprint', 'grantsForApproval', 'lifecycleExport', 'operatorSteps', 'schemaVersion', 'service',
  'trust',
];
const REAL_FINGERPRINT_KEYS = ['confirmation', 'confirmedAt', 'confirmedBy', 'display', 'sha256'];
const REAL_CLASS_KEYS = ['gets', 'lastAt', 'searches'];
const subsetOf = (fixture: object, real: string[]) => Object.keys(fixture).every((key) => real.includes(key));

test('the stand-in answers carry exactly the keys the live backend suite pins', () => {
  const source = adminSource(HAND, 'hand-made');
  expect(Object.keys(source).sort()).toEqual(REAL_SOURCE_KEYS);
  expect(Object.keys(administration([source])).sort()).toEqual(REAL_ADMINISTRATION_KEYS);
  expect(Object.keys(connector()).sort()).toEqual(REAL_DEFAULT_CONNECTOR_KEYS);
  for (const one of connector().setupSteps) expect(Object.keys(one).sort()).toEqual(REAL_SETUP_STEP_KEYS);
  expect(Object.keys(source.ownerPlane).sort()).toEqual(REAL_OWNER_PLANE_KEYS);
  expect(subsetOf(REGISTRATION, REAL_REGISTRATION_KEYS)).toBe(true);
  expect(subsetOf(REGISTRATION.fingerprint, REAL_FINGERPRINT_KEYS)).toBe(true);
  for (const cls of ['reached', 'sourceFailure', 'refusedForCaller'] as const) {
    expect(Object.keys(status('estate')[cls]).sort()).toEqual(REAL_CLASS_KEYS);
  }
});

test('an administrator sees a hand-registered source marked as such, with its settings as NAMES, and the page never reads GET /services', async () => {
  serve({
    admin: { status: 200, body: { success: true, sources: [adminSource(HAND, 'hand-made')] } },
    status: () => ({ status: 200, body: status('estate') }),
  });
  view();
  const card = (await screen.findByRole('heading', { name: 'Source hand-made' })).closest('li')!;
  expect(within(card).getByText('Registered by hand')).toBeInTheDocument();
  expect(within(card).getByText('https://hand-made.example.org/knowledge/search')).toBeInTheDocument();
  expect(within(card).getByText(/knowledge-source\/hand-made \(resolves in this core\)/)).toBeInTheDocument();
  expect(within(card).getByText(/never its value/)).toBeInTheDocument();
  expect(document.body.textContent).not.toContain(SECRET);
  expect(screen.getByRole('link', { name: /Register a new source in Administration/ })).toHaveAttribute('href', '/admin/services');
  expect(urls().some((u) => /\/services(\/|\?|$)/.test(u))).toBe(false);
  expect(urls()).not.toContain('/api/knowledge-sources');
});

test('an administrator\'s registered source shows the registration state with the fingerprint caveat', async () => {
  serve({
    admin: { status: 200, body: { success: true, sources: [adminSource(REGISTERED, 'registered', { registrationOrigin: 'services', registration: REGISTRATION, confirmedByLabel: 'Ada Admin' })] } },
    status: () => ({ status: 200, body: status('estate') }),
  });
  view();
  const card = (await screen.findByRole('heading', { name: 'Source registered' })).closest('li')!;
  expect(within(card).getByText('Registered through Services')).toBeInTheDocument();
  expect(within(card).getByText(/AB:CD:EF\. Checked by a person at registration, not at each connection\./)).toBeInTheDocument();
  expect(within(card).getByText(/Compared on screen, .*, by Ada Admin/)).toBeInTheDocument();
  expect(within(card).getByText('Not placed in this core yet')).toBeInTheDocument();
  expect(within(card).getByText('2 outstanding')).toBeInTheDocument();
});

test('the built-in board source shows no endpoint and no credential', async () => {
  serve({
    admin: { status: 200, body: { success: true, sources: [adminSource(BOARD, 'board', { inProcess: true, registrationOrigin: 'built-in', ownerPlane: null, protocolVersion: 1, compartmentMode: null, compartments: ['reports', 'tasks'] })] } },
    status: () => ({ status: 200, body: status('estate') }),
  });
  view();
  const card = (await screen.findByRole('heading', { name: 'Source board' })).closest('li')!;
  expect(within(card).getByText('Built in')).toBeInTheDocument();
  expect(within(card).getByText('reports, tasks')).toBeInTheDocument();
  expect(within(card).getByText(/no endpoint and no credential/)).toBeInTheDocument();
});

test('a person who is not an administrator sees their own sources, their own figures, and none of the owner-plane fields', async () => {
  serve({
    admin: { status: 403, body: { code: 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_ADMINISTRATOR' } },
    sources: { status: 200, body: { success: true, sources: [{ id: HAND, slug: 'hand-made', name: 'Source hand-made', description: 'About', protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['note'], claimsMode: 'asserted' }] } },
    status: () => ({ status: 200, body: status('own', { reached: { searches: 3, gets: 1, lastAt: '2026-10-24T10:00:00.000Z' } }) }),
  });
  view();
  const card = (await screen.findByRole('heading', { name: 'Source hand-made' })).closest('li')!;
  expect(await within(card).findByText('3 searches and 1 read')).toBeInTheDocument();
  // Owner ruling E574: the own line counts the viewer's own Connectors and Agents too, and says so.
  expect(within(card).getByText('Your searches and reads of this source, and those of your own Connectors and Agents, last 7 days.')).toBeInTheDocument();
  expect(within(card).queryByText('Registration')).toBeNull();
  expect(within(card).queryByText(/Settings held by the core/)).toBeNull();
  expect(within(card).queryByText(/Credential reference/)).toBeNull();
  expect(screen.queryByRole('link', { name: /Register a new source/ })).toBeNull();
});

test('reachability reads in words: successes, failures, and a refusal that is never called an outage', async () => {
  serve({
    admin: { status: 200, body: { success: true, sources: [adminSource(HAND, 'hand-made')] } },
    status: () => ({
      status: 200,
      body: status('estate', {
        reached: { searches: 5, gets: 2, lastAt: '2026-10-24T10:00:00.000Z' },
        sourceFailure: { searches: 1, gets: 0, lastAt: '2026-10-23T09:00:00.000Z' },
        refusedForCaller: { searches: 2, gets: 0, lastAt: null },
      }),
    }),
  });
  view();
  expect(await screen.findByText('5 searches and 2 reads')).toBeInTheDocument();
  expect(screen.getByText('1 search and 0 reads')).toBeInTheDocument();
  expect(screen.getByText(/Every search and read of this source, last 7 days/)).toBeInTheDocument();
  expect(screen.getByText(/2 searches and 0 reads\. The source declined the request; this is not counted as an outage\./)).toBeInTheDocument();
  expect(screen.getByText(/a search whose audit write failed is not counted/)).toBeInTheDocument();
});

test('no recorded activity says so and shows "none in 7 days", never a zero outage', async () => {
  serve({
    admin: { status: 200, body: { success: true, sources: [adminSource(HAND, 'hand-made')] } },
    status: () => ({ status: 200, body: status('estate') }),
  });
  view();
  expect(await screen.findByText(/No searches or reads of this source were recorded in the last 7 days/)).toBeInTheDocument();
  expect(screen.queryByText('Source failures')).toBeNull();
});

test('a status read the viewer may not make says "not available", and a failed one offers Retry', async () => {
  let attempt = 0;
  serve({
    admin: { status: 200, body: { success: true, sources: [adminSource(HAND, 'a-source'), adminSource(REGISTERED, 'b-source')] } },
    status: (id) => {
      if (id === HAND) return { status: 404 };
      attempt += 1;
      return attempt === 1 ? { status: 500 } : { status: 200, body: status('estate', { reached: { searches: 1, gets: 0, lastAt: null } }) };
    },
  });
  view();
  expect(await screen.findByText('Reachability is not available for this source.')).toBeInTheDocument();
  expect(await screen.findByText('Reachability could not be read just now.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry reachability of Source b-source' }));
  expect(await screen.findByText('1 search and 0 reads')).toBeInTheDocument();
});

test('a list that cannot be read is an error with Retry, never an empty list', async () => {
  let attempt = 0;
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/knowledge-source-administration')) {
      attempt += 1;
      if (attempt === 1) return { ok: false, status: 500, json: async () => ({}) } as Response;
      return { ok: true, status: 200, json: async () => ({ sources: [] }) } as Response;
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  });
  view();
  expect(await screen.findByRole('alert')).toHaveTextContent('The sources could not be listed just now.');
  expect(screen.queryByText(/No knowledge sources are available/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('No knowledge sources are available to you.')).toBeInTheDocument();
});

test('a source without an installed plugin says its settings are managed by its installer; with one, it links to the plugin settings page', async () => {
  serve({
    admin: { status: 200, body: { success: true, sources: [adminSource(HAND, 'hand-made')] } },
    status: () => ({ status: 200, body: status('estate') }),
  });
  const first = view();
  expect(await screen.findByText(/managed by the source's own installer/)).toBeInTheDocument();
  first.unmount();
  pluginsHolder.plugins = [{
    name: 'claw-hand-made', version: '1.0.0', description: '', healthy: true, sidebar: [], routes: [], api_base: '/plugins/hand-made',
    schema_version: 'rh.plugin/1', settings: [{ id: 'deployment', label: 'Deployment settings', scope: 'deployment', path: '/s', capability: 'c' }],
  }];
  view();
  const link = await screen.findByRole('link', { name: 'Open Source hand-made settings' });
  expect(link).toHaveAttribute('href', '/settings/plugins?plugin=claw-hand-made&setting=deployment');
  await waitFor(() => expect(screen.queryByText(/managed by the source's own installer/)).toBeNull());
});

test('pluginSettingsLink matches by slug, needs a healthy v1 plugin with a deployment page, and never invents a link', () => {
  const plugin = (over: Partial<PluginInfo>): PluginInfo => ({
    name: 'relaybrain', version: '1', description: '', healthy: true, sidebar: [], routes: [], api_base: '/plugins/relaybrain',
    schema_version: 'rh.plugin/1', settings: [{ id: 'deployment', label: 'Deployment', scope: 'deployment', path: '/p', capability: 'c' }], ...over,
  });
  expect(pluginSettingsLink({ slug: 'relaybrain' }, [plugin({})])?.href).toBe('/settings/plugins?plugin=relaybrain&setting=deployment');
  expect(pluginSettingsLink({ slug: 'other' }, [plugin({})])).toBeNull();
  expect(pluginSettingsLink({ slug: 'relaybrain' }, [plugin({ healthy: false })])).toBeNull();
  expect(pluginSettingsLink({ slug: 'relaybrain' }, [plugin({ schema_version: undefined })])).toBeNull();
  expect(pluginSettingsLink({ slug: 'relaybrain' }, [plugin({ settings: [{ id: 'me', label: 'Mine', scope: 'personal', path: '/p', capability: 'c' }] })])).toBeNull();
  expect(pluginSettingsLink({ slug: '' }, [plugin({ name: '' })])).toBeNull();
});

test('a pinned source (D1-d) shows the one certificate the board trusts at each connection', async () => {
  const pinned = { ...REGISTRATION, trust: { mode: 'pinned', certificate: { display: '12:34:56' }, replace: null } };
  serve({
    admin: { status: 200, body: { success: true, sources: [adminSource(REGISTERED, 'registered', { registrationOrigin: 'services', registration: pinned, confirmedByLabel: 'Ada Admin' })] } },
    status: () => ({ status: 200, body: status('estate') }),
  });
  view();
  const card = (await screen.findByRole('heading', { name: 'Source registered' })).closest('li')!;
  expect(within(card).getByText(/12:34:56\. Pinned: the board trusts exactly this certificate at each connection\./)).toBeInTheDocument();
  expect(within(card).queryByText(/not at each connection/)).toBeNull();
});

// ── Owner ruling E622 (K-C8 option A): Sources I can use ──

const viewerSource = (id: string, slug: string, usableBecause: unknown[]) => ({
  id, slug, name: `Source ${slug}`, description: '', protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['note'], usableBecause,
});
const NOT_ADMIN: Answer = { status: 403, body: { code: 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_ADMINISTRATOR' } };

test('a person who is not an administrator sees "Sources I can use", each with why: a grant, a selector, compartments, root or administrator', async () => {
  serve({
    admin: NOT_ADMIN,
    sources: { status: 200, body: { success: true, sources: [
      viewerSource(HAND, 'hand-made', [{ basis: 'grant' }, {
        basis: 'compartment', projectId: 'p-1', projectName: 'Launch plan', operation: 'read', expiresAt: null, via: 'group',
      }]),
      viewerSource(REGISTERED, 'registered', [{ basis: 'selector' }, { basis: 'project', projectId: 'p-1', projectName: 'Launch plan' }]),
      viewerSource(BOARD, 'board', [{ basis: 'root' }, { basis: 'administrator' }]),
    ] } },
    status: () => ({ status: 200, body: status('own') }),
  });
  view();
  expect(await screen.findByRole('heading', { name: 'Sources I can use' })).toBeInTheDocument();
  const hand = (await screen.findByRole('heading', { name: 'Source hand-made' })).closest('li')!;
  expect(within(hand).getByRole('heading', { name: 'Why you can use it' })).toBeInTheDocument();
  expect(within(hand).getByText('An access grant on this source')).toBeInTheDocument();
  expect(within(hand).getByText('Compartment read on Project Launch plan, through a Group; no expiry')).toBeInTheDocument();
  const registered = screen.getByRole('heading', { name: 'Source registered' }).closest('li')!;
  expect(within(registered).getByText('An access profile whose selector covers this source')).toBeInTheDocument();
  expect(within(registered).getByText('Read access on Project Launch plan')).toBeInTheDocument();
  const board = screen.getByRole('heading', { name: 'Source board' }).closest('li')!;
  expect(within(board).getByText('Root: every source')).toBeInTheDocument();
  expect(within(board).getByText('Your Account is an administrator')).toBeInTheDocument();
  // Every card keeps its own-searches line (E574) beside the why.
  expect(await within(hand).findByText(/Your searches and reads of this source/)).toBeInTheDocument();
  expect(within(hand).getByRole('button', { name: 'Request access to Source hand-made' })).toBeInTheDocument();
});

test('Request access opens the existing Request-a-change dialog on that one source\'s compartment', async () => {
  serve({
    admin: NOT_ADMIN,
    sources: { status: 200, body: { success: true, sources: [viewerSource(HAND, 'hand-made', [{ basis: 'grant' }]), viewerSource(REGISTERED, 'registered', [{ basis: 'selector' }])] } },
    status: () => ({ status: 200, body: status('own') }),
  });
  view();
  fireEvent.click(await screen.findByRole('button', { name: 'Request access to Source registered' }));
  const dialog = await screen.findByRole('dialog', { name: 'Request a change' });
  const select = within(dialog).getByLabelText('Knowledge source') as HTMLSelectElement;
  expect(Array.from(select.options).map((option) => option.value)).toEqual([REGISTERED]);
  expect(within(dialog).getByText('Projects to read')).toBeInTheDocument();
});

test('an empty set names nothing and offers Request access for the read grant on a knowledge Service', async () => {
  serve({ admin: NOT_ADMIN, sources: { status: 200, body: { success: true, sources: [] } } });
  view();
  expect(await screen.findByText('No knowledge sources are available to you.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
  const dialog = await screen.findByRole('dialog', { name: 'Request a change' });
  expect(within(dialog).getByLabelText(/Knowledge Service id/)).toBeInTheDocument();
  expect(urls().filter((u) => /knowledge-source-status/.test(u))).toEqual([]);
});

test('an administrator\'s cards carry no why and no Request access: theirs is the administrator list', async () => {
  serve({
    admin: { status: 200, body: { success: true, sources: [adminSource(HAND, 'hand-made')] } },
    status: () => ({ status: 200, body: status('estate') }),
  });
  view();
  const card = (await screen.findByRole('heading', { name: 'Source hand-made' })).closest('li')!;
  expect(screen.getByRole('heading', { name: 'Sources' })).toBeInTheDocument();
  expect(within(card).queryByText('Why you can use it')).toBeNull();
  expect(within(card).queryByRole('button', { name: /Request access/ })).toBeNull();
});

test('KA-4 part C: a viewer may ask for a new source in words; an administrator registers instead', async () => {
  serve({ admin: NOT_ADMIN, sources: { status: 200, body: { success: true, sources: [] } } });
  const { unmount } = view();
  expect(await screen.findByText('No knowledge sources are available to you.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Request a new source' }));
  const dialog = await screen.findByRole('dialog', { name: 'Request a new source' });
  expect(within(dialog).getByLabelText(/^Which source, and why/)).toBeInTheDocument();
  expect(within(dialog).queryByLabelText(/Knowledge Service id/)).toBeNull();
  unmount();
  serve({
    admin: { status: 200, body: { success: true, sources: [adminSource(HAND, 'hand-made')] } },
    status: () => ({ status: 200, body: status('estate') }),
  });
  view();
  await screen.findByRole('heading', { name: 'Source hand-made' });
  expect(screen.queryByRole('button', { name: 'Request a new source' })).toBeNull();
});

// ── Owner ruling E543: the built-in default knowledge connector ──
const boardSource = () => adminSource(BOARD, 'board', { inProcess: true, registrationOrigin: 'built-in', ownerPlane: null });

test('a fresh install: the RelayBrain card follows the board source, with the six steps, the host-only two marked, and the set-up link', async () => {
  serve({ admin: { status: 200, body: administration([boardSource(), adminSource(HAND, 'hand-made')]) }, status: () => ({ status: 200, body: status('estate') }) });
  view();
  const card = await screen.findByTestId('default-connector-card');
  const cards = screen.getAllByRole('listitem').filter((li) => li.classList.contains('knowledge-sources-card'));
  expect(cards.map((li) => li.querySelector('h3')?.textContent)).toEqual([
    'Source board', 'RelayBrain — Built-in default knowledge connector', 'Source hand-made']);
  expect(within(card).getByText('Built-in default connector · Available (Solo-Compose)')).toBeInTheDocument();
  const steps = within(card).getAllByRole('listitem');
  expect(steps).toHaveLength(6);
  expect(steps.filter((li) => /confirm on the RelayBrain host/.test(li.textContent ?? ''))).toHaveLength(2);
  expect(within(card).getByText('install-init-and-clock-soak --estate <estate>')).toBeInTheDocument();
  expect(within(card).getAllByRole('button', { name: /^Copy the command of step/ })).toHaveLength(6);
  expect(within(card).getByRole('link', { name: 'Set up RelayBrain in Administration → Services' })).toHaveAttribute('href', '/admin/services?connector=relaybrain');
  expect(within(card).queryByRole('link', { name: 'Open RelayBrain settings' })).toBeNull();
  expect(within(card).queryByRole('alert')).toBeNull();
});

test("the RelayBrain card links to the standalone plugin's settings when it is installed, and warns of an entry placed too early", async () => {
  pluginsHolder.plugins = [{
    name: 'claw-relaybrain', version: '1.0.0', description: '', healthy: true, sidebar: [], routes: [], api_base: '/plugins/relaybrain',
    schema_version: 'rh.plugin/1', settings: [{ id: 'deployment', label: 'Deployment settings', scope: 'deployment', path: '/s', capability: 'c' }],
  }];
  serve({ admin: { status: 200, body: administration([boardSource()], connector({ credentialEntryConflict: true })) }, status: () => ({ status: 200, body: status('estate') }) });
  view();
  const card = await screen.findByTestId('default-connector-card');
  expect(within(card).getByRole('link', { name: 'Open RelayBrain settings' })).toHaveAttribute('href', '/settings/plugins?plugin=claw-relaybrain&setting=deployment');
  expect(within(card).getByRole('alert')).toHaveTextContent('An entry named knowledge-source/relaybrain is already in RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS');
});

test.each([
  ['registered through Services', 'services', 'registered-pending-operator', 'Built-in default connector · Registered through Services'],
  ['registered by hand', 'by-hand', 'by-hand', 'Built-in default connector · Registered by hand'],
])('once RelayBrain is %s: no placeholder card, its own card carries the badge', async (_label, origin, state, badge) => {
  const RELAYBRAIN = 'd4444444-4444-4444-8444-444444444444';
  serve({
    admin: { status: 200, body: administration([boardSource(), adminSource(RELAYBRAIN, 'relaybrain', { registrationOrigin: origin })],
      connector({ status: state, serviceId: RELAYBRAIN, origin })) },
    status: () => ({ status: 200, body: status('estate') }),
  });
  view();
  const card = (await screen.findByRole('heading', { name: 'Source relaybrain' })).closest('li')!;
  expect(within(card).getByText(badge)).toBeInTheDocument();
  expect(screen.queryByTestId('default-connector-card')).toBeNull();
  // Only the built-in default carries the badge.
  const board = screen.getByRole('heading', { name: 'Source board' }).closest('li')!;
  expect(within(board).queryByText(/Built-in default connector/)).toBeNull();
});

test('a person who is not an administrator never sees the default connector card', async () => {
  serve({
    admin: { status: 403, body: { code: 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_ADMINISTRATOR', defaultConnector: connector() } },
    sources: { status: 200, body: { success: true, sources: [] } },
  });
  view();
  await screen.findByText('No knowledge sources are available to you.');
  expect(screen.queryByTestId('default-connector-card')).toBeNull();
});

test('shows honest digestion badges ("word search only", "not transcribed (off)", "sent to <provider>") and admin link', async () => {
  const S1 = 'e1111111-1111-4111-8111-111111111111';
  const S2 = 'e2222222-2222-4222-8222-222222222222';
  serve({
    admin: {
      status: 200,
      body: administration([
        {
          ...adminSource(S1, 'relaybrain'),
          documents: {
            maxBytes: 16 * 1024 * 1024,
            mediaTypes: ['application/pdf'],
            digestion: {
              ocr: true,
              ocrLanguages: ['eng', 'pol'],
              captions: false,
              layout: 'docling',
              embeddings: 'off',
              transcription: 'off',
            },
          },
        },
        {
          ...adminSource(S2, 'cloud-kb'),
          documents: {
            maxBytes: 16 * 1024 * 1024,
            mediaTypes: ['application/pdf'],
            digestion: {
              ocr: true,
              ocrProvider: 'mistral-ocr',
              captions: true,
              visionProvider: 'openai',
              visionModel: 'gpt-4o-mini',
              layout: 'docling',
              embeddings: 'multimodal',
              embeddingsExternal: true,
              embeddingsProvider: 'gemini-embedding-2',
              transcription: 'external',
              transcriptionExternal: true,
              transcriptionProvider: 'openai',
            },
          },
        },
      ]),
    },
    status: () => ({ status: 200, body: status('estate') }),
  });
  view();
  const s1Badges = await screen.findByTestId(`digestion-badges-${S1}`);
  expect(s1Badges).toHaveTextContent('word search only');
  expect(s1Badges).toHaveTextContent('not transcribed (off)');
  const s2Badges = await screen.findByTestId(`digestion-badges-${S2}`);
  expect(s2Badges).toHaveTextContent('sent to gemini-embedding-2');
  expect(s2Badges).toHaveTextContent('sent to openai');
  expect(s2Badges).toHaveTextContent('OCR (mistral-ocr)');
  expect(s2Badges).toHaveTextContent('captions (openai: gpt-4o-mini)');
  expect(screen.getAllByRole('link', { name: 'Configure digestion settings' })[0]).toHaveAttribute(
    'href',
    `/admin/digestion?source=${S1}`,
  );
});
