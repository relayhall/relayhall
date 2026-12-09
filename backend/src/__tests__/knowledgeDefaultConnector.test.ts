/**
 * The built-in default knowledge connector (card 33c82a99, owner ruling E543;
 * design amendment F14-DKC). The fast-tier half: no database.
 *
 *   (V) the description is derived from what the core can see, never seeded:
 *       four states (available, registered with operator steps pending, core
 *       side ready, registered by hand), six steps, the two steps only the
 *       RelayBrain host can observe never ticked, a credential entry placed
 *       before registration shown as a problem, never as progress;
 *   (F) the facts are read from the existing tables only: the one non-retired
 *       Service with the slug, its registration row and its live grants;
 *   (E) both administrator reads carry it as `defaultConnector`, and each row
 *       says `builtInDefault` by its slug alone; the gate still decides first;
 *   (M) MCP's concise answers lead with its status and next step, inside the
 *       untrusted-data wrapper, and keep `registrations: none`;
 *   (S) setup.sh prints the same six commands the core describes.
 *
 * Nothing here creates a principal, a grant or a credential, and no answer
 * carries a secret value.
 */
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';

jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
jest.mock('../routes/knowledge', () => ({
  listQueryableSources: jest.fn(),
  knowledgeAssertionIssuer: jest.fn(() => 'https://board.example.test'),
}));
jest.mock('../mcp/rest', () => ({ ...jest.requireActual('../mcp/rest'), board: jest.fn() }));

import { pool } from '../db/connection';
import { board } from '../mcp/rest';
import { toolByName } from '../mcp/registry';
import {
  DEFAULT_KNOWLEDGE_CONNECTOR_REFERENCE, DEFAULT_KNOWLEDGE_CONNECTOR_SLUG, defaultKnowledgeConnectorFacts,
  defaultKnowledgeConnectorView, isBuiltInDefaultSlug, type DefaultConnectorFacts,
} from '../services/KnowledgeSourceRegistration';
import * as registrations from '../services/KnowledgeSourceRegistration';
import { recordLifecyclePublicKey, recordLifecycleSelection } from '../services/KnowledgeLifecycleExporter';
import { knowledgeSourceService } from '../services/KnowledgeSourceService';
import { serviceRegistry } from '../services/ServiceRegistry';
import { knowledgeSourceAdministrationRouter } from '../routes/knowledgeSourcePages';
import { knowledgeSourceRegistrationsRouter } from '../routes/knowledgeSourceRegistrations';
import { generateSelfSignedCertificate } from './support/selfSignedCertificate';
import crypto from 'crypto';

const query = pool.query as jest.Mock;
const boardMock = board as jest.Mock;

// Built, not written out: a fixture that looks like a credential would be a publication-gate finding.
const SECRET = ['seeded', 'default', 'connector', 'bearer'].join('-');
const RELAYBRAIN_ID = '44444444-0000-4000-8000-0000000000c4';
const OTHER_ID = '55555555-0000-4000-8000-0000000000c5';
const BOARD_ID = '00000000-0000-4000-8000-0000000000b0';
const ACCOUNT_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ENV = 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS';
const STEP_IDS = ['install-init-and-clock-soak', 'register-bundle', 'core-exporter-and-bearer',
  'apply-return-bundle-and-lifecycle-soak', 'verify-readiness', 'grant-read-access'];

type FactService = NonNullable<DefaultConnectorFacts['service']>;
const service = (extra: Partial<FactService> = {}): FactService => ({
  id: RELAYBRAIN_ID, credentialReference: DEFAULT_KNOWLEDGE_CONNECTOR_REFERENCE, trust: 'default',
  certificatePem: null, certificateSha256: null, registered: true, liveGrant: false, ...extra,
});
const view = (s: FactService | null) => defaultKnowledgeConnectorView({ service: s });
const done = (v: ReturnType<typeof view>) => v.setupSteps.map((step) => step.done);
const setEnv = (entries: Record<string, unknown>) => { process.env[ENV] = JSON.stringify(entries); };
/** Record what the exporter records when it signs a generation for a source (in process memory). */
function signGeneration(id: string, parts: { selection?: boolean; key?: boolean } = { selection: true, key: true }) {
  if (parts.selection) recordLifecycleSelection({ sourceId: id, accountIds: [], projectIds: [] } as never);
  if (parts.key) recordLifecyclePublicKey(id, 'kid-1', crypto.generateKeyPairSync('ed25519').privateKey);
}

afterEach(() => { delete process.env[ENV]; });

describe('(V) the description, derived from what the core can see', () => {
  it('a fresh install: available, unregistered, nothing ticked, six steps in order, the host-only two marked', () => {
    const v = view(null);
    expect(v).toMatchObject({
      slug: 'relaybrain', name: 'RelayBrain', builtInDefault: true, defaultProfile: 'solo-compose', pluginName: 'relaybrain',
      credentialReference: 'knowledge-source/relaybrain', status: 'available', serviceId: null, origin: 'unregistered',
      trustMode: null, pinnedCertificate: null, credentialResolves: false, credentialEntryConflict: false,
      lifecycleExport: { configured: false, keyRecorded: false },
      defaultEndpoints: {
        queryEndpoint: 'https://relaybrain-gateway:8443/knowledge/search',
        getEndpoint: 'https://relaybrain-gateway:8443/knowledge/get', writeEndpoint: null,
      },
    });
    expect(v.setupSteps.map((step) => step.id)).toEqual(STEP_IDS);
    expect(done(v)).toEqual([false, false, false, false, false, false]);
    expect(v.setupSteps.map((step) => step.hostOnly)).toEqual([false, false, false, true, true, false]);
    expect(v.setupSteps.map((step) => step.plane)).toEqual(['host', 'dashboard-or-cli', 'host', 'host', 'host', 'dashboard-or-cli']);
    expect(v.setupSteps[2].command).toContain('--service <service-id>,');
    expect(v.setupSteps[3].command).toContain('return-bundle <service-id> --json');
    expect(v.setupSteps[4].command).toContain('knowledge-status <service-id>');
  });

  it('every step tells the operator the real commands: both soaks, the subnet, the warning, the grant', () => {
    const commands = view(null).setupSteps.map((step) => step.command);
    expect(commands[0]).toBe('sudo relaybrain install init --estate <estate> --profile solo-compose --source-dir <the RelayBrain source tree> '
      + '--clock-probe <the clock_probe binary> --clock-probe-sha256 <its sha256> && sudo relaybrain install soak-clock --estate <estate>');
    expect(commands[1]).toContain('relayhall knowledge source register --bundle-file relaybrain-registration.json --slug relaybrain --allowed-network');
    expect(commands[1]).toContain('--allowed-network <the RelayBrain compose subnet');
    expect(commands[1]).toContain('makes a new channel bearer and a new gateway certificate');
    expect(commands[2]).toContain('add the entry knowledge-source/relaybrain to RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS and restart the core once');
    expect(commands[3]).toContain('sudo relaybrain install soak-lifecycle --estate <estate>');
    // Clean-install rehearsal G6: search by meaning needs the embedder; it is in the step, as root.
    expect(commands[4]).toContain('sudo relaybrain install embedder --estate <estate> --download');
    expect(commands[5]).toContain('knowledge-contents:read');
  });

  it.each([
    ['an entry that does not resolve', { 'knowledge-source/relaybrain': {} }, false],
    ['an entry that resolves', { 'knowledge-source/relaybrain': { bearer: SECRET } }, true],
    ['an entry a person reads as the same name', { 'Knowledge-Source/RelayBrain': { bearer: SECRET } }, false],
  ])('before registration, %s is a conflict, never progress', (_label, entries, resolves) => {
    setEnv(entries);
    const v = view(null);
    expect(v.status).toBe('available');
    expect(v.credentialEntryConflict).toBe(true);
    expect(v.credentialResolves).toBe(resolves);
    expect(done(v)).toEqual([false, false, false, false, false, false]);
    expect(JSON.stringify(v)).not.toContain(SECRET);
  });

  it('before registration, an entry under another name is no conflict', () => {
    setEnv({ 'knowledge-source/other': { bearer: SECRET } });
    expect(view(null).credentialEntryConflict).toBe(false);
  });

  it('registered, nothing placed: operator steps pending; steps 1 and 2 ticked, the id interpolated', () => {
    const v = view(service());
    expect(v).toMatchObject({ status: 'registered-pending-operator', origin: 'services', serviceId: RELAYBRAIN_ID, trustMode: 'default' });
    expect(done(v)).toEqual([true, true, false, false, false, false]);
    expect(v.setupSteps[2].command).toContain(`--service ${RELAYBRAIN_ID},`);
    expect(v.setupSteps[4].command).toContain(`knowledge-status ${RELAYBRAIN_ID}`);
  });

  it('registered: a placed entry is progress, not a conflict', () => {
    setEnv({ 'knowledge-source/relaybrain': { bearer: SECRET } });
    const v = view(service());
    expect(v.credentialEntryConflict).toBe(false);
    expect(v.credentialResolves).toBe(true);
  });

  it('registered: the credential is read under the reference the Service row records', () => {
    setEnv({ 'knowledge-source/relaybrain': { bearer: SECRET } });
    expect(view(service({ credentialReference: 'knowledge-source/elsewhere' })).credentialResolves).toBe(false);
  });

  it('core side ready only when the bearer resolves AND the exporter has a selection AND a recorded key', () => {
    const id = '44444444-0000-4000-8000-0000000000d1';
    setEnv({ 'knowledge-source/relaybrain': { bearer: SECRET } });
    signGeneration(id);
    const v = view(service({ id }));
    expect(v.status).toBe('core-side-ready');
    expect(v.lifecycleExport).toEqual({ configured: true, keyRecorded: true });
    // Steps 4 and 5 stay unticked: the core cannot see the RelayBrain host.
    expect(done(v)).toEqual([true, true, true, false, false, false]);
    expect(JSON.stringify(v)).not.toContain(SECRET);
  });

  it.each([
    ['no bearer', { selection: true, key: true }, false],
    ['no exporter selection', { selection: false, key: true }, true],
    ['no recorded key', { selection: true, key: false }, true],
  ])('each part of core-side readiness is required: %s stays pending', (_label, parts, bearer) => {
    const id = crypto.randomUUID();
    if (bearer) setEnv({ 'knowledge-source/relaybrain': { bearer: SECRET } });
    signGeneration(id, parts);
    const v = view(service({ id }));
    expect(v.status).toBe('registered-pending-operator');
    expect(v.setupSteps[2].done).toBe(false);
  });

  it('registered by hand: a Service with the slug and no registration row', () => {
    const v = view(service({ registered: false }));
    expect(v).toMatchObject({ status: 'by-hand', origin: 'by-hand', serviceId: RELAYBRAIN_ID });
    // E1186: the hand registration satisfies the register step (and says never to register it again);
    // the rest needs the core to see it working (knowledgeLegacyDefaultConnector.test.ts).
    expect(done(v)).toEqual([true, true, false, false, false, false]);
    expect(v.setupSteps[1].note).toContain('Do not register it again');
    expect(v.legacySource).toMatchObject({ registeredBeforeBundles: true, recognisedBy: 'slug', serviceSlug: 'relaybrain', working: false });
  });

  it('step 6 is ticked by a live grant naming the Service, and only then', () => {
    expect(view(service({ liveGrant: true })).setupSteps[5].done).toBe(true);
    expect(view(service({ liveGrant: false })).setupSteps[5].done).toBe(false);
  });

  it('a pinned Service shows its pinned certificate fingerprint and expiry; a default one shows none', () => {
    const leaf = generateSelfSignedCertificate({ commonName: 'relaybrain-gateway', dnsNames: ['relaybrain-gateway'], serverLeaf: true });
    const sha256 = crypto.createHash('sha256').update(new crypto.X509Certificate(leaf.cert).raw).digest('hex');
    const pinned = view(service({ trust: 'pinned', certificatePem: leaf.cert, certificateSha256: sha256 }));
    expect(pinned.trustMode).toBe('pinned');
    expect(pinned.pinnedCertificate).toEqual({ sha256, notAfter: new Date(new crypto.X509Certificate(leaf.cert).validTo).toISOString() });
    expect(JSON.stringify(pinned)).not.toContain('PRIVATE KEY');
    expect(view(service()).pinnedCertificate).toBeNull();
  });

  it('builtInDefault follows the slug alone', () => {
    expect(isBuiltInDefaultSlug('relaybrain')).toBe(true);
    for (const slug of ['RelayBrain', 'claw-relaybrain', 'relaybrain-2', 'board', '', null]) expect(isBuiltInDefaultSlug(slug)).toBe(false);
    expect(DEFAULT_KNOWLEDGE_CONNECTOR_SLUG).toBe('relaybrain');
  });
});

describe('(F) the facts come from the existing tables, read-only', () => {
  it('reads the one non-retired Service with the slug, whether it is registered and whether a live grant names it', async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    const facts = await defaultKnowledgeConnectorFacts({ query: async (sql: string, params?: unknown[]) => {
      seen.push({ sql, params: params ?? [] });
      return { rows: [{ id: RELAYBRAIN_ID, knowledge_core_credential_ref: 'knowledge-source/relaybrain', knowledge_endpoint_trust: 'pinned',
        knowledge_endpoint_certificate_pem: null, knowledge_endpoint_certificate_sha256: null, registered: true, live_grant: false }] };
    } });
    expect(seen).toHaveLength(1);
    const sql = seen[0].sql.replace(/\s+/g, ' ');
    expect(seen[0].params).toEqual(['relaybrain']);
    expect(sql).toMatch(/^SELECT /);
    expect(sql).toContain('FROM services s WHERE s.slug = $1 AND s.retired_at IS NULL AND s.status <> \'retired\'');
    expect(sql).toContain('EXISTS (SELECT 1 FROM knowledge_source_registrations r WHERE r.service_id = s.id) AS registered');
    expect(sql).toContain("g.resource_type = 'service' AND g.resource_id = s.id AND (g.expires_at IS NULL OR g.expires_at > NOW())");
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
    expect(facts.service).toMatchObject({ id: RELAYBRAIN_ID, registered: true, liveGrant: false, trust: 'pinned' });
  });

  it('no row: a fresh install', async () => {
    expect(await defaultKnowledgeConnectorFacts({ query: async () => ({ rows: [] }) })).toEqual({ service: null });
  });
});

// ── the two administrator reads ──
const SESSION = (role: string) => ({
  authMethod: 'session', scopes: [], userId: `u-${role}`, sessionRole: role, principal: { id: ACCOUNT_A, handle: `u-${role}`, role },
});
const summary = (id: string, slug: string) => ({
  id, slug, name: `Source ${slug}`, description: '', inProcess: slug === 'board', classes: [], compartments: [],
  protocol_version: 2, compartment_mode: null, categories: [],
});
const serviceRecord = (id: string, slug: string) => ({
  id, slug, name: `Source ${slug}`, status: 'published', currentDescriptorVersion: 1,
  knowledgeQueryEndpoint: slug === 'board' ? null : `https://${slug}.example.org/knowledge/search`, knowledgeGetEndpoint: null,
  knowledgeWriteEndpoint: null, knowledgeCoreCredentialRef: slug === 'board' ? null : `knowledge-source/${slug}`,
  knowledgeClaimsMode: 'asserted', knowledgeSubjectMode: 'pairwise', knowledgeRelevantGroups: [], knowledgeAllowedNetworks: [],
});
const REGISTRATION = (id: string) => ({ service_id: id, certificate_sha256: 'ab'.repeat(32), fingerprint_confirmation: 'checked',
  confirmed_by: ACCOUNT_A, confirmed_at: new Date('2026-01-05T10:00:00.000Z'), bundle_sha256: 'cd'.repeat(32), step_up_token_id: 'tok' });

let auth: Record<string, unknown> = SESSION('admin');
let factRows: Array<Record<string, unknown>> = [];
let server: http.Server;
let baseUrl: string;
function get(route: string): Promise<{ status: number; text: string; body: any }> {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}${route}`, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => { let body: unknown = null; try { body = JSON.parse(text); } catch { body = null; } resolve({ status: res.statusCode ?? 0, text, body }); });
    }).on('error', reject);
  });
}
beforeAll((ready) => {
  const app = express();
  app.use((req, _res, next) => { Object.assign(req, auth); next(); });
  app.use('/knowledge-source-administration', knowledgeSourceAdministrationRouter);
  app.use('/knowledge-source-registrations', knowledgeSourceRegistrationsRouter);
  server = app.listen(0, '127.0.0.1', () => {
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    ready();
  });
});
afterAll((closed) => { server.close(() => closed()); });

describe('(E) both administrator reads carry the description and the per-row flag', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    query.mockReset();
    auth = SESSION('admin');
    factRows = [];
    query.mockImplementation(async (sql: string) => {
      if (/WHERE s\.slug = \$1/.test(sql)) return { rows: factRows };
      // E1186: no Service with the slug: the read-only fallback looks for a by-hand RelayBrain Service (none here).
      if (sql.includes("LIKE 'relaybrain-%'")) return { rows: [] };
      if (/FROM knowledge_source_registrations r JOIN services s/.test(sql)) return { rows: [REGISTRATION(RELAYBRAIN_ID)] };
      if (/FROM principals/.test(sql)) return { rows: [{ id: ACCOUNT_A, display_name: 'Ada Admin', handle: 'ada' }] };
      throw new Error(`unexpected query: ${sql}`);
    });
    jest.spyOn(knowledgeSourceService, 'listKnowledgeCapableSources').mockResolvedValue(
      [summary(BOARD_ID, 'board'), summary(RELAYBRAIN_ID, 'relaybrain'), summary(OTHER_ID, 'other')] as never);
    jest.spyOn(serviceRegistry, 'getByIdOrSlug').mockImplementation((async (id: string) => (
      id === BOARD_ID ? serviceRecord(BOARD_ID, 'board') : id === RELAYBRAIN_ID ? serviceRecord(RELAYBRAIN_ID, 'relaybrain') : serviceRecord(OTHER_ID, 'other'))) as never);
    jest.spyOn(registrations, 'listRegistrations').mockResolvedValue([
      { service: serviceRecord(RELAYBRAIN_ID, 'relaybrain'), registration: REGISTRATION(RELAYBRAIN_ID) },
      { service: serviceRecord(OTHER_ID, 'other'), registration: REGISTRATION(OTHER_ID) },
    ] as never);
  });

  it('GET /knowledge-source-administration: defaultConnector beside sources, builtInDefault on every row by slug', async () => {
    const answer = await get('/knowledge-source-administration');
    expect(answer.status).toBe(200);
    expect(Object.keys(answer.body).sort()).toEqual(['defaultConnector', 'schemaVersion', 'sources', 'success']);
    expect(answer.body.defaultConnector).toMatchObject({ slug: 'relaybrain', status: 'available', serviceId: null });
    expect(Object.fromEntries(answer.body.sources.map((s: any) => [s.slug, s.builtInDefault])))
      .toEqual({ board: false, relaybrain: true, other: false });
  });

  it('GET /knowledge-source-registrations: defaultConnector beside registrations, builtInDefault on every row by slug', async () => {
    factRows = [{ id: RELAYBRAIN_ID, knowledge_core_credential_ref: 'knowledge-source/relaybrain', knowledge_endpoint_trust: 'default',
      knowledge_endpoint_certificate_pem: null, knowledge_endpoint_certificate_sha256: null, registered: true, live_grant: false }];
    const answer = await get('/knowledge-source-registrations');
    expect(answer.status).toBe(200);
    expect(Object.keys(answer.body).sort()).toEqual(['defaultConnector', 'registrations', 'schemaVersion', 'success']);
    expect(answer.body.defaultConnector).toMatchObject({ status: 'registered-pending-operator', serviceId: RELAYBRAIN_ID, origin: 'services' });
    expect(answer.body.registrations.map((r: any) => [r.service.slug, r.builtInDefault])).toEqual([['relaybrain', true], ['other', false]]);
  });

  it('the gate decides first: a refused caller reads no description and no table', async () => {
    auth = SESSION('editor');
    for (const route of ['/knowledge-source-administration', '/knowledge-source-registrations']) {
      const answer = await get(route);
      expect(answer.status).toBe(403);
      expect(answer.text).not.toContain('defaultConnector');
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('carries no secret value: the bearer placed in the environment never reaches either body', async () => {
    setEnv({ 'knowledge-source/relaybrain': { bearer: SECRET }, 'knowledge-source/other': { bearer: SECRET } });
    for (const route of ['/knowledge-source-administration', '/knowledge-source-registrations']) {
      const answer = await get(route);
      expect(answer.status).toBe(200);
      expect(answer.text).not.toContain(SECRET);
      expect(answer.body.defaultConnector.credentialEntryConflict).toBe(true);
    }
  });
});

describe('(M) MCP: the concise line, as data, and registrations: none kept', () => {
  const envelopeFor = (status: string, steps: Array<{ command: string; done: boolean; hostOnly: boolean }>) => ({
    success: true, schemaVersion: 'x', defaultConnector: { slug: 'relaybrain', name: 'RelayBrain', status, setupSteps: steps },
  });
  const call = async (tool: string, envelope: Record<string, unknown>, detailed = false) => {
    boardMock.mockReset();
    boardMock.mockResolvedValue(envelope);
    return toolByName(tool)!.handler(detailed ? { response_format: 'detailed' } : {}, { authorization: 'Bearer rh_dev_fixture', toolName: tool } as never);
  };

  it('administration list: the status and the first undone step, inside the untrusted-data fence', async () => {
    const text = await call('relayhall_knowledge_source_administration_list', { ...envelopeFor('available', [
      { command: 'step-one-command', done: false, hostOnly: false }, { command: 'two', done: false, hostOnly: false }]), sources: [] });
    expect(text).toContain('defaultConnector: RelayBrain (slug: relaybrain) [available] — next: step-one-command');
    expect(text.indexOf('defaultConnector:')).toBeLessThan(text.indexOf('sources: none'));
    expect(text).toMatch(/untrusted data/);
  });

  it('registration list: a host-only next step says to confirm on the RelayBrain host; registrations: none follows', async () => {
    const text = await call('relayhall_knowledge_source_registration_list', { ...envelopeFor('core-side-ready', [
      { command: 'one', done: true, hostOnly: false }, { command: 'host-step', done: false, hostOnly: true }]), registrations: [] });
    expect(text).toContain('[core-side-ready] — next: confirm on the RelayBrain host');
    expect(text).not.toContain('host-step');
    const lines = text.split('\n');
    const at = lines.findIndex((line) => line.startsWith('defaultConnector:'));
    expect(lines[at + 1]).toBe('registrations: none');
  });

  it('detailed mode returns the envelope whole, defaultConnector included', async () => {
    const envelope = { ...envelopeFor('available', []), registrations: [] };
    const text = await call('relayhall_knowledge_source_registration_list', envelope, true);
    expect(JSON.parse(text).defaultConnector).toEqual(envelope.defaultConnector);
  });

  it('no description in the envelope: the concise answer is as before', async () => {
    const text = await call('relayhall_knowledge_source_registration_list', { success: true, registrations: [] });
    expect(text).not.toContain('defaultConnector');
    expect(text).toContain('registrations: none');
  });
});

describe('(S) setup.sh prints the same six commands the core describes', () => {
  it('every step command of the description appears in setup.sh --with-default-knowledge', () => {
    const script = fs.readFileSync(path.resolve(__dirname, '../../../setup.sh'), 'utf8');
    for (const step of view(null).setupSteps) {
      expect(script).toContain(step.command.replace(/<service-id>/g, '$sid'));
    }
  });
});

describe('(T) setup.sh --with-default-knowledge --install driven host contract (E820 C0(b))', () => {
  const script = fs.readFileSync(path.resolve(__dirname, '../../../setup.sh'), 'utf8');

  it('exposes --install, --estate, --non-interactive, --dry-run, --init-arg docs, and pluggable binary hooks while keeping read-only mode', () => {
    expect(script).toContain('--install) DEFAULT_KNOWLEDGE_INSTALL=1 ;;');
    expect(script).toContain('--estate) shift;');
    expect(script).toContain('--non-interactive) DEFAULT_KNOWLEDGE_NON_INTERACTIVE=1 ;;');
    expect(script).toContain('--dry-run) DEFAULT_KNOWLEDGE_DRY_RUN=1 ;;');
    expect(script).toContain('--init-arg --source-dir=');
    expect(script).toContain('DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN=${RELAYHALL_DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN:-relaybrain}');
    expect(script).toContain('DEFAULT_KNOWLEDGE_GATE_EXIT=2');
    expect(script).toContain('if default_knowledge_check; then exit 0; else exit 1; fi');
  });

  it('stops explicitly at every human or root gate, honours authoritative install-state.json steps, validates Core return-bundle {kid, jwk}, and never reads secrets/channel.secret', () => {
    for (const gate of [
      'dk_install_gate "soak-clock"',
      'dk_install_gate "register-step-up"',
      'dk_install_gate "knowledge-exporter"',
      'dk_install_gate "place-channel-bearer"',
      'dk_install_gate "restart-core"',
      'dk_install_gate "return-bundle"',
      'dk_install_gate "soak-lifecycle"',
    ]) {
      expect(script).toContain(gate);
    }
    expect(script).toContain('secrets directory must never be read');
    expect(script).not.toContain('clock-measurement.json');
    expect(script).not.toContain('lifecycle-measurement.json');
    expect(script).toContain('set(lk.keys()) != {"kid", "jwk"}');
    expect(script).toContain('Allowed networks:        $allowed_display');
    expect(script).toContain("skipping '$register_subcmd' so secrets/channel.secret and tls/gateway.pem are not regenerated");
    expect(script).toContain('Certificate SHA-256 mismatch (N5)');
  });
});
