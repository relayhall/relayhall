/**
 * E1186: the built-in default knowledge connector recognises a working
 * knowledge Service registered BY HAND before registration bundles existed
 * (no `knowledge_source_registrations` row) and shows its real state, instead
 * of "Available to set up" with nothing ticked. Fast tier: no database.
 *
 * Three cases, each on the facts reader, the derived view and the MCP line:
 *   bundle-registered        a registration row: unchanged, no legacy source;
 *   legacy-registered-working a by-hand Service the core holds the bearer for,
 *                            exports the lifecycle of and renews: steps ticked,
 *                            the plain "registered before bundles" line;
 *   nothing registered       a fresh install: available, nothing ticked.
 * Read-only: no query writes, and nothing registers or republishes a source.
 */
jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
jest.mock('../mcp/rest', () => ({ ...jest.requireActual('../mcp/rest'), board: jest.fn() }));

import crypto from 'crypto';
import { pool } from '../db/connection';
import { board } from '../mcp/rest';
import { toolByName } from '../mcp/registry';
import {
  DEFAULT_KNOWLEDGE_CONNECTOR_REFERENCE, LEGACY_DEFAULT_CONNECTOR_SQL, LEGACY_REGISTRATION_NOTE, defaultKnowledgeConnectorFacts,
  defaultKnowledgeConnectorView, deriveDefaultKnowledgeConnector, type DefaultConnectorFacts,
} from '../services/KnowledgeSourceRegistration';
import * as exporter from '../services/KnowledgeLifecycleExporter';
import { recordLifecyclePublicKey, recordLifecycleSelection } from '../services/KnowledgeLifecycleExporter';

const query = pool.query as jest.Mock;
const boardMock = board as jest.Mock;
const ENV = 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS';
// Built, not written out: a fixture that looks like a credential would be a publication-gate finding.
const SECRET = ['legacy', 'fixture', 'channel', 'value'].join('-');
const LEGACY_REF = 'knowledge-source/example-legacy';
const RENEWED_AT = '2026-11-30T09:00:00.000Z';
const REACHED_AT = '2026-11-30T08:59:00.000Z';

type FactService = NonNullable<DefaultConnectorFacts['service']>;
const legacy = (id: string, extra: Partial<FactService> = {}): FactService => ({
  id, credentialReference: LEGACY_REF, trust: 'default', certificatePem: null, certificateSha256: null,
  registered: false, liveGrant: true, recognisedBy: 'legacy-name', slug: 'relaybrain-example', name: 'RelayBrain Example', ...extra,
});
const pinView = (extra: Partial<ReturnType<typeof exporter.readLifecyclePinStatusView>> = {}) => ({
  configured: true, pinMode: 'revision' as const, currentServiceState: null, acceptedServiceStates: [], acceptedStateCount: 0,
  lastGoodRenewalAt: RENEWED_AT, lastRefusalReason: null, lastRefusalAt: null, staleSinceAt: null, ...extra,
});
function exportLifecycle(id: string) {
  recordLifecycleSelection({ sourceId: id, accountIds: [], projectIds: [] } as never);
  recordLifecyclePublicKey(id, 'kid-1', crypto.generateKeyPairSync('ed25519').privateKey);
}
const done = (view: ReturnType<typeof defaultKnowledgeConnectorView>) => view.setupSteps.map((step) => step.done);
const hostOnly = (view: ReturnType<typeof defaultKnowledgeConnectorView>) => view.setupSteps.map((step) => step.hostOnly);

afterEach(() => {
  delete process.env[ENV];
  jest.restoreAllMocks();
  query.mockReset();
});

describe('legacy-registered, working', () => {
  it('ticks what the core sees, says it was registered before bundles, and never offers registering it again', () => {
    const id = crypto.randomUUID();
    process.env[ENV] = JSON.stringify({ [LEGACY_REF]: { bearer: SECRET } });
    exportLifecycle(id);
    jest.spyOn(exporter, 'readLifecyclePinStatusView').mockReturnValue(pinView());
    const view = defaultKnowledgeConnectorView({ service: legacy(id, { lastReachedAt: REACHED_AT }) });
    expect(view).toMatchObject({ status: 'by-hand', origin: 'by-hand', serviceId: id, credentialResolves: true, credentialEntryConflict: false });
    expect(done(view)).toEqual([true, true, true, true, true, true]);
    expect(hostOnly(view)).toEqual([false, false, false, false, false, false]);
    expect(view.setupSteps[1].note).toBe(LEGACY_REGISTRATION_NOTE);
    expect(view.setupSteps[1].note).toContain('Do not register it again');
    expect(view.setupSteps[3].note).toContain(RENEWED_AT);
    expect(view.setupSteps[4].note).toContain(REACHED_AT);
    expect(view.legacySource).toEqual({
      registeredBeforeBundles: true, recognisedBy: 'legacy-name', serviceSlug: 'relaybrain-example', serviceName: 'RelayBrain Example',
      working: true, lastGoodRenewalAt: RENEWED_AT, lifecycleStaleSinceAt: null, lastReachedAt: REACHED_AT,
      summary: 'RelayBrain Example (relaybrain-example) was registered by hand before registration bundles existed and is working: '
        + 'the core holds its bearer and sees good lifecycle renewals.',
    });
    expect(JSON.stringify(view)).not.toContain(SECRET);
  });

  it('working without a reached call in seven days: readiness stays for the host to confirm', () => {
    const id = crypto.randomUUID();
    process.env[ENV] = JSON.stringify({ [LEGACY_REF]: { bearer: SECRET } });
    exportLifecycle(id);
    jest.spyOn(exporter, 'readLifecyclePinStatusView').mockReturnValue(pinView());
    const view = defaultKnowledgeConnectorView({ service: legacy(id, { lastReachedAt: null }) });
    expect(done(view)).toEqual([true, true, true, true, false, true]);
    expect(hostOnly(view)).toEqual([false, false, false, false, true, false]);
  });

  it.each([
    ['a stale lifecycle', { staleSinceAt: RENEWED_AT }, true],
    ['no good renewal yet', { lastGoodRenewalAt: null }, true],
    ['no bearer in the core', {}, false],
  ])('by hand but not seen working (%s): registered-by-hand ticks only, no false progress', (_label, pin, bearer) => {
    const id = crypto.randomUUID();
    if (bearer) process.env[ENV] = JSON.stringify({ [LEGACY_REF]: { bearer: SECRET } });
    exportLifecycle(id);
    jest.spyOn(exporter, 'readLifecyclePinStatusView').mockReturnValue(pinView(pin));
    const view = defaultKnowledgeConnectorView({ service: legacy(id, { lastReachedAt: REACHED_AT }) });
    expect(view.status).toBe('by-hand');
    expect(view.legacySource?.working).toBe(false);
    expect(view.legacySource?.summary).toContain('the core does not see it working yet');
    expect(done(view).slice(3, 5)).toEqual([false, false]);
    expect(hostOnly(view).slice(3, 5)).toEqual([true, true]);
    expect(view.setupSteps[3].note).toContain('confirm the lifecycle on the RelayBrain host');
    expect(view.setupSteps[1]).toMatchObject({ done: true, note: LEGACY_REGISTRATION_NOTE });
  });

  it('the facts reader falls back to a by-hand RelayBrain Service, read-only, preferring the one the core works with', async () => {
    const working = crypto.randomUUID();
    const idle = crypto.randomUUID();
    process.env[ENV] = JSON.stringify({ [LEGACY_REF]: { bearer: SECRET } });
    exportLifecycle(working);
    const seen: string[] = [];
    const facts = await defaultKnowledgeConnectorFacts({ query: async (sql: string) => {
      seen.push(sql.replace(/\s+/g, ' '));
      if (seen.length === 1) return { rows: [] };
      return { rows: [
        { id: idle, slug: 'relaybrain-other', name: 'RelayBrain Other', knowledge_core_credential_ref: 'unplaced-ref', knowledge_endpoint_trust: 'default', live_grant: false },
        { id: working, slug: 'relaybrain-example', name: 'RelayBrain Example', knowledge_core_credential_ref: LEGACY_REF, knowledge_endpoint_trust: 'default', live_grant: true },
      ] };
    } } as never);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(LEGACY_DEFAULT_CONNECTOR_SQL.replace(/\s+/g, ' '));
    expect(seen[1]).toContain('NOT EXISTS (SELECT 1 FROM knowledge_source_registrations r WHERE r.service_id = s.id)');
    expect(seen[1]).toContain("s.slug LIKE 'relaybrain-%' OR LOWER(s.name) LIKE 'relaybrain%'");
    for (const sql of seen) expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|UPSERT)\b/i);
    expect(facts.service).toMatchObject({
      id: working, registered: false, liveGrant: true, recognisedBy: 'legacy-name', slug: 'relaybrain-example', name: 'RelayBrain Example',
    });
  });

  it('derive reads the last reached call from the core audit, and an unreadable audit is no reached call', async () => {
    const id = crypto.randomUUID();
    query.mockImplementation(async (sql: string) => {
      if (/FROM services s WHERE s\.slug = \$1/.test(sql.replace(/\s+/g, ' '))) return { rows: [] };
      if (sql.includes("LIKE 'relaybrain-%'")) {
        return { rows: [{ id, slug: 'relaybrain-example', name: 'RelayBrain Example', knowledge_core_credential_ref: LEGACY_REF, live_grant: false }] };
      }
      throw new Error('audit table unavailable');
    });
    const view = await deriveDefaultKnowledgeConnector();
    expect(view.serviceId).toBe(id);
    expect(view.legacySource).toMatchObject({ serviceSlug: 'relaybrain-example', lastReachedAt: null });
    for (const [sql] of query.mock.calls) expect(String(sql)).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
  });
});

describe('bundle-registered', () => {
  it('a registration row: no legacy source and no notes, the steps as before', () => {
    const id = crypto.randomUUID();
    const view = defaultKnowledgeConnectorView({ service: {
      id, credentialReference: DEFAULT_KNOWLEDGE_CONNECTOR_REFERENCE, trust: 'default', certificatePem: null, certificateSha256: null,
      registered: true, liveGrant: false,
    } });
    expect(view).toMatchObject({ status: 'registered-pending-operator', origin: 'services', legacySource: null });
    expect(done(view)).toEqual([true, true, false, false, false, false]);
    expect(view.setupSteps.map((step) => step.note)).toEqual([null, null, null, null, null, null]);
  });

  it('a Service with the slug relaybrain is found by its slug and no fallback query runs', async () => {
    const seen: string[] = [];
    await defaultKnowledgeConnectorFacts({ query: async (sql: string) => {
      seen.push(sql);
      return { rows: [{ id: crypto.randomUUID(), knowledge_core_credential_ref: DEFAULT_KNOWLEDGE_CONNECTOR_REFERENCE, registered: true, live_grant: false }] };
    } } as never);
    expect(seen).toHaveLength(1);
  });
});

describe('nothing registered', () => {
  it('no Service by the slug and no by-hand RelayBrain: available, nothing ticked, no legacy source', async () => {
    const facts = await defaultKnowledgeConnectorFacts({ query: async () => ({ rows: [] }) } as never);
    expect(facts).toEqual({ service: null });
    const view = defaultKnowledgeConnectorView(facts);
    expect(view).toMatchObject({ status: 'available', origin: 'unregistered', serviceId: null, legacySource: null });
    expect(done(view)).toEqual([false, false, false, false, false, false]);
    expect(hostOnly(view)).toEqual([false, false, false, true, true, false]);
  });
});

describe('MCP: the concise line carries the legacy state as data', () => {
  const call = async (tool: string, envelope: Record<string, unknown>) => {
    boardMock.mockReset();
    boardMock.mockResolvedValue(envelope);
    return toolByName(tool)!.handler({}, { authorization: 'Bearer rh_dev_fixture', toolName: tool } as never) as Promise<string>;
  };
  const connector = (legacySource: Record<string, unknown> | null) => ({
    slug: 'relaybrain', name: 'RelayBrain', status: 'by-hand', legacySource,
    setupSteps: [{ command: 'one', done: true, hostOnly: false }, { command: 'grant', done: false, hostOnly: false }],
  });

  it.each(['relayhall_knowledge_source_registration_list', 'relayhall_knowledge_source_administration_list'])('%s', async (tool) => {
    const text = await call(tool, { success: true, registrations: [], sources: [], defaultConnector: connector({
      registeredBeforeBundles: true, serviceSlug: 'relaybrain-example', serviceName: 'RelayBrain Example', working: true,
      lastGoodRenewalAt: RENEWED_AT, lastReachedAt: REACHED_AT,
    }) });
    expect(text).toContain('defaultConnector: RelayBrain (slug: relaybrain) [by-hand] — next: grant');
    expect(text).toContain(`registered by hand before bundles: RelayBrain Example (relaybrain-example) [working]; last lifecycle renewal ${RENEWED_AT}; last reached ${REACHED_AT}`);
    expect(text).toMatch(/untrusted data/);
  });

  it('without a legacy source no extra line', async () => {
    const text = await call('relayhall_knowledge_source_registration_list', { success: true, registrations: [], defaultConnector: connector(null) });
    expect(text).not.toContain('registered by hand before bundles');
  });
});
