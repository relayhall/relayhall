/**
 * Card 653be44f · `GET /principals/me/connectors` — the own-chain read model
 * behind the day-one connection flow (owner design record 99d6b0ad §3.1).
 *
 * What these tests are for, stated so a later reader does not have to guess:
 *
 *  1. CONCEALMENT IS STRUCTURAL. The route takes no id. The claim under test
 *     is that the SQL the route issues is anchored on the CALLER's own
 *     principal id — so the two-principal test does not merely check that Bob
 *     gets a 404 on Alice's row (there is no row parameter to try), it checks
 *     that the query Bob's request produces asks for BOB's subtree. A second
 *     identity that received Alice's rows would be a substrate defect the
 *     status code could never show.
 *  2. NO SECRET LEAVES. Asserted twice and from opposite ends: the response
 *     body carries no credential-shaped string, and the SQL never NAMES a
 *     secret column except as the `IS NOT NULL` revealability test.
 *  3. The re-showable instructions are rendered by the §7.4 composer with a
 *     placeholder where the token was — so they cannot drift from the pack,
 *     and re-opening them hands out nothing.
 *
 * The REAL route over an armed pool; assertions read the SQL issued and the
 * body rendered. No database is contacted.
 */
import express from 'express';
import http from 'http';

jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
}));

import { pool } from '../db/connection';
import { sharedAuthorizationMiddleware } from '../middleware/sharedAuthorization';
import principalsRouter from '../routes/principals';
import { credentialState, summarizeObjectCap } from '../services/OwnConnectorsService';
import { auditService } from '../services/AuditService';
import { serviceRegistry, ServiceRegistryError } from '../services/ServiceRegistry';
import { toolRegistryService } from '../services/ToolRegistryService';
import { composeBootstrapPrompt, composeConfigurationGuidance } from '../utils/onboardingPack';
import { scopesForRole } from '../utils/identityScopes';
import { requiredScopeFor } from '../utils/scopeMap';

const ALICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONNECTOR = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AGENT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

let server: http.Server;
let baseUrl: string;
let statements: Array<{ sql: string; params: unknown[] }>;
/** Whose session the next request runs as. */
let actingPrincipalId: string;
let actingRole: string;
let actingAuthMethod: string;
let actingScopes: string[];
let actingSessionRole: string | null;
/** Rows the armed pool hands back for the connector query. */
let connectorRows: Array<Record<string, unknown>>;

const CONNECTOR_ROW = {
  id: CONNECTOR,
  handle: 'connector-laptop',
  display_name: 'Laptop',
  status: 'active',
  last_seen_at: new Date('2026-09-04T09:00:00Z'),
  purpose: 'Connector for service laptop',
  service_id: '99999999-9999-4999-8999-999999999999',
  slug: 'laptop',
  name: 'Laptop',
  description: 'Claude Code',
  service_status: 'draft',
  runtime_mode: 'direct',
  service_created_at: new Date('2026-09-04T08:00:00Z'),
};

const AGENT_ROW = {
  id: AGENT,
  handle: 'agent-task-1',
  display_name: null,
  status: 'active',
  last_seen_at: null,
  parent_principal_id: CONNECTOR,
  bound_task_id: '77777777-7777-4777-8777-777777777777',
  minted_under_warrant_id: null,
  terminated_at: null,
};

const LIVE_CREDENTIAL = {
  id: '11111111-1111-4111-8111-111111111111',
  principal_id: CONNECTOR,
  key_id: 'rh_dev_abcde',
  label: 'Laptop',
  scopes: ['tasks:read', 'tasks:write'],
  created_at: new Date('2026-09-04T08:00:00Z'),
  expires_at: null,
  revoked_at: null,
  last_used_at: new Date('2026-09-04T09:30:00Z'),
  reveal_count: 0,
  grace_until: null,
  transport: 'any',
  revealable: true,
};

const REVOKED_CREDENTIAL = {
  ...LIVE_CREDENTIAL,
  id: '22222222-2222-4222-8222-222222222222',
  key_id: 'rh_dev_fghij',
  revoked_at: new Date('2026-09-04T09:00:00Z'),
  revealable: true,
};

const AGENT_CREDENTIAL = {
  ...LIVE_CREDENTIAL,
  id: '33333333-3333-4333-8333-333333333333',
  principal_id: AGENT,
  key_id: 'rh_dev_klmno',
  label: null,
};

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).principal = { id: actingPrincipalId, handle: 'someone', kind: 'human', role: actingRole };
    (req as any).userId = 'someone';
    (req as any).scopes = actingScopes;
    (req as any).authMethod = actingAuthMethod;
    (req as any).sessionRole = actingSessionRole;
    next();
  });
  app.use('/principals', principalsRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  statements = [];
  actingPrincipalId = ALICE;
  actingRole = 'user';
  actingAuthMethod = 'session';
  actingScopes = ['tasks:read', 'principals:read', 'services:write'];
  actingSessionRole = null;
  connectorRows = [CONNECTOR_ROW];
  (pool.query as jest.Mock).mockImplementation(async (text: string, params: unknown[]) => {
    const sql = String(text).replace(/\s+/g, ' ').trim();
    statements.push({ sql, params });
    if (sql.includes('JOIN services s ON s.principal_id = p.id')) return { rows: connectorRows };
    if (sql.includes("kind = 'agent'")) return { rows: [AGENT_ROW] };
    if (sql.includes(CREDENTIAL_QUERY)) {
      return { rows: [LIVE_CREDENTIAL, REVOKED_CREDENTIAL, AGENT_CREDENTIAL] };
    }
    if (sql.includes('FROM telemetry_frames')) return { rows: [] };
    throw new Error(`unexpected sql: ${sql.slice(0, 120)}`);
  });
});

const get = () => fetch(`${baseUrl}/principals/me/connectors`);

// The credential read of the page (RF-4 4.6: the Connector read now carries the resolver's OAuth
// facts, whose EXISTS subqueries also name principal_credentials, so the credential read is named exactly).
const CREDENTIAL_QUERY = 'FROM principal_credentials WHERE principal_id = ANY';

describe('GET /principals/me/connectors — the caller own chain', () => {
  it('returns a server-verified transport standing for root and administrator sessions only', async () => {
    const viewer = async () => (await (await get()).json() as any).mayLoosenCredentialTransport;
    expect(await viewer()).toBe(false);
    actingRole = 'admin';
    expect(await viewer()).toBe(true);
    actingRole = 'operator';
    expect(await viewer()).toBe(true);
    actingSessionRole = 'user';
    expect(await viewer()).toBe(false);
    actingSessionRole = null;
    actingAuthMethod = 'principal_api_key';
    expect(await viewer()).toBe(false);
    actingRole = 'user'; actingScopes = ['root'];
    expect(await viewer()).toBe(true);
  });
  it('returns the Connector, its credentials and the Agents minted beneath it', async () => {
    const response = await get();
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.connectors).toHaveLength(1);
    const connector = body.connectors[0];
    expect(connector.principalId).toBe(CONNECTOR);
    expect(connector.service.slug).toBe('laptop');
    expect(connector.service.description).toBe('Claude Code');
    expect(connector.credentials.map((c: any) => c.state)).toEqual(['live', 'revoked']);
    expect(connector.agents).toHaveLength(1);
    expect(connector.agents[0].id).toBe(AGENT);
    expect(connector.agents[0].boundTaskId).toBe('77777777-7777-4777-8777-777777777777');
    // The Agent's own credential rides under the Agent, never under the
    // Connector: the chain the page draws is the chain the read model built.
    expect(connector.agents[0].credentials.map((c: any) => c.id)).toEqual([AGENT_CREDENTIAL.id]);
    expect(connector.credentials.map((c: any) => c.id)).not.toContain(AGENT_CREDENTIAL.id);
  });

  it('RELAYHAL-33: queries and returns stored + derived automationMarked fields across GET /principals/me/connectors', async () => {
    connectorRows = [
      {
        ...CONNECTOR_ROW,
        account_kind: 'human',
        service_kind: 'connector',
        automation_marked: true,
        automation_marked_by_principal_id: ALICE,
        automation_marked_at: new Date('2026-12-08T10:00:00Z'),
      },
      {
        ...CONNECTOR_ROW,
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        service_id: '88888888-8888-4888-8888-888888888888',
        slug: 'derived-bot',
        name: 'Derived Bot',
        account_kind: 'service',
        service_kind: 'connector',
        automation_marked: false,
        automation_marked_by_principal_id: null,
        automation_marked_at: null,
      },
    ];
    const response = await get();
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    const connectorQuery = statements.find((s) => s.sql.includes('JOIN services s ON s.principal_id = p.id'))!;
    expect(connectorQuery.sql).toContain('s.automation_marked');
    expect(connectorQuery.sql).toContain('acct.kind AS account_kind');
    expect(body.connectors[0].service).toMatchObject({
      automationMarked: true,
      automationMarkStored: true,
      automationMarkDerived: false,
      automationMarkedByPrincipalId: ALICE,
      automationMarkedAt: '2026-12-08T10:00:00.000Z',
    });
    expect(body.connectors[1].service).toMatchObject({
      automationMarked: true,
      automationMarkStored: false,
      automationMarkDerived: true,
      automationMarkedByPrincipalId: null,
      automationMarkedAt: null,
    });
  });

  it('anchors the query on the CALLER own principal id — the concealment is in the WHERE, not a post-filter', async () => {
    await get();
    const connectorQuery = statements.find((s) => s.sql.includes('JOIN services s ON s.principal_id = p.id'))!;
    expect(connectorQuery.sql).toContain('WHERE p.parent_principal_id = $1');
    expect(connectorQuery.params[0]).toBe(ALICE);
  });

  it('TWO PRINCIPALS: a second session asks for its OWN subtree, never the first one', async () => {
    await get();
    statements = [];
    actingPrincipalId = BOB;
    connectorRows = [];
    const response = await get();
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.connectors).toEqual([]);
    const connectorQuery = statements.find((s) => s.sql.includes('JOIN services s ON s.principal_id = p.id'))!;
    expect(connectorQuery.params[0]).toBe(BOB);
    expect(connectorQuery.params).not.toContain(ALICE);
    // An empty chain short-circuits: no credential or agent query is issued
    // with an empty id list, so an empty array can never be read as "every row".
    expect(statements.filter((s) => s.sql.includes(CREDENTIAL_QUERY))).toHaveLength(0);
  });

  it('NO SECRET LEAVES — the body carries no credential-shaped string', async () => {
    const body = await (await get()).text();
    expect(body).not.toMatch(/secretOnce/);
    expect(body).not.toMatch(/secret_hash/);
    expect(body).not.toMatch(/secret_ciphertext/);
    // The PUBLIC key id is expected — it names a credential without being one.
    expect(body).toContain('rh_dev_abcde');
    // The leak control uses the grammar the board actually mints,
    // `rh_<env>_<keyId>.<secret>` (PrincipalService.parsePrincipalKey), with a
    // DOT before the secret. A live QA probe written with an underscore there
    // matched nothing at all, so its "no credential leaked" answer was true by
    // construction — which is why the pattern is proved able to FIRE here
    // before it is trusted to stay silent.
    const TOKEN = /rh_(live|dev)_[A-Za-z0-9]{6,64}\.[A-Za-z0-9_-]{20,128}/;
    expect(TOKEN.test('rh_dev_ab12cd34ef56.SECRETVALUE0000000000')).toBe(true);
    expect(TOKEN.test('rh_dev_abcde')).toBe(false);
    expect(body).not.toMatch(TOKEN);
  });

  it('NO SECRET LEAVES — the SQL names a secret column only as the revealability test', async () => {
    await get();
    const credentialQuery = statements.find((s) => s.sql.includes(CREDENTIAL_QUERY))!;
    expect(credentialQuery.sql).toContain('secret_ciphertext IS NOT NULL AS revealable');
    expect(credentialQuery.sql).not.toContain('secret_hash');
    expect(credentialQuery.sql.match(/secret_ciphertext/g)).toHaveLength(1);
    expect(credentialQuery.sql).toContain("credential_type NOT IN ('password', 'obo_token')");
  });

  it('re-showable instructions carry the PLACEHOLDER where the one-time token was', async () => {
    const body = await (await get()).json() as any;
    const placeholder = body.instructions.credentialPlaceholder;
    expect(placeholder).toBe('<paste your connection credential here>');
    expect(body.instructions.bootstrapLine).toContain(body.instructions.boardEndpoint);
    expect(JSON.stringify(body.instructions.mcpConfig)).toContain(placeholder);
    expect(body.instructions.cliEnv.join('\n')).toContain(placeholder);
    // Card 94e8bb0b: the bootstrap prompt and the guidance are re-shown verbatim,
    // composed from the endpoint alone, so the placeholder never reaches them.
    const mcpEndpoint = `${body.instructions.boardEndpoint}/mcp`;
    expect(body.instructions.bootstrapPrompt).toBe(composeBootstrapPrompt(mcpEndpoint));
    expect(body.instructions.configurationGuidance).toEqual(composeConfigurationGuidance(mcpEndpoint));
    expect(body.instructions.bootstrapPrompt).not.toContain(placeholder);
    // The placeholder must not be mistakable for a credential: the auth
    // middleware parses `rh_<env>_<id>_<secret>`, and this parses as nothing.
    expect(placeholder).not.toMatch(/^rh_/);
  });

  it('answers 404 when the session resolves no principal, exactly as /principals/me does', async () => {
    const app = express();
    app.use((req, _res, next) => { (req as any).scopes = ['principals:read']; next(); });
    app.use('/principals', principalsRouter);
    const local = http.createServer(app);
    await new Promise<void>((resolve) => local.listen(0, resolve));
    const port = (local.address() as any).port;
    const response = await fetch(`http://127.0.0.1:${port}/principals/me/connectors`);
    expect(response.status).toBe(404);
    await new Promise<void>((resolve) => local.close(() => resolve()));
  });

  it('answers 503, not 500, while the identity substrate is unmigrated', async () => {
    (pool.query as jest.Mock).mockImplementation(async () => {
      const error: any = new Error('relation "services" does not exist');
      error.code = '42P01';
      throw error;
    });
    const response = await get();
    expect(response.status).toBe(503);
  });
});

/**
 * The state derivation, at its BOUNDARIES. A test that samples the interior
 * of an ordering is satisfied by a constant; these fix the exact instants
 * where one word must become another, and the precedence between two
 * conditions that are true at once.
 */
describe('credentialState', () => {
  const now = Date.parse('2026-09-04T12:00:00.000Z');

  it('is live when nothing has ended', () => {
    expect(credentialState({ revokedAt: null, graceUntil: null, expiresAt: null }, now)).toBe('live');
  });

  it('expires at the instant expiry is reached, not one millisecond later', () => {
    expect(credentialState({ revokedAt: null, graceUntil: null, expiresAt: '2026-09-04T12:00:00.000Z' }, now)).toBe('expired');
    expect(credentialState({ revokedAt: null, graceUntil: null, expiresAt: '2026-09-04T12:00:00.001Z' }, now)).toBe('live');
  });

  it('revocation outranks a grace window and an expiry that are also set', () => {
    expect(credentialState({
      revokedAt: '2026-09-04T11:00:00.000Z',
      graceUntil: '2026-09-05T00:00:00.000Z',
      expiresAt: '2026-09-04T00:00:00.000Z',
    }, now)).toBe('revoked');
  });

  it('a grace window that has ELAPSED is never reported as still working (review finding P2)', () => {
    // `utils/credentialAcceptance.ts` answers CREDENTIAL_GRACE_ELAPSED at
    // `graceUntil <= now`. Reporting a non-null grace_until as `graced` told a
    // person their credential was "replaced, still working" after the door had
    // already stopped accepting it. Before / AT / after, like the expiry pin.
    const before = credentialState({ revokedAt: null, graceUntil: '2026-09-04T12:00:00.001Z', expiresAt: null }, now);
    const at = credentialState({ revokedAt: null, graceUntil: '2026-09-04T12:00:00.000Z', expiresAt: null }, now);
    const after = credentialState({ revokedAt: null, graceUntil: '2026-09-04T11:59:59.999Z', expiresAt: null }, now);
    expect(before).toBe('graced');
    expect(at).toBe('replaced');
    expect(after).toBe('replaced');
  });

  it('expiry is decided BEFORE grace, exactly as the acceptance predicate orders them', () => {
    // credentialAcceptance checks revoked -> expired -> grace. A row that is
    // both expired and inside a live grace window must read `expired`, or the
    // screen and the door disagree about why it stopped working.
    expect(credentialState({
      revokedAt: null,
      graceUntil: '2026-09-05T00:00:00.000Z',
      expiresAt: '2026-09-04T00:00:00.000Z',
    }, now)).toBe('expired');
  });

  it('a graced predecessor reads as graced even though its expiry has not passed', () => {
    expect(credentialState({
      revokedAt: null, graceUntil: '2026-09-05T00:00:00.000Z', expiresAt: '2026-09-06T00:00:00.000Z',
    }, now)).toBe('graced');
  });
});

describe('summarizeObjectCap (S2 canonical project vector parity)', () => {
  const p1 = '11111111-1111-4111-8111-111111111111';
  const mkRules = (verbs: Array<'read' | 'write' | 'admin'>) => [
    { resourceType: 'project', selectorForm: 'exact', selectorIds: [p1], verbs },
    { resourceType: 'phase', selectorForm: 'all-in-project', selectorIds: [p1], verbs },
    { resourceType: 'task', selectorForm: 'all-in-project', selectorIds: [p1], verbs },
  ];

  it("recognizes §2.2 item 1 canonical 3-rule vector with ['read', 'write'] as mode 'projects'", () => {
    expect(summarizeObjectCap({ scopes: 'parent', objects: mkRules(['read', 'write']) })).toEqual({
      mode: 'projects',
      rules: mkRules(['read', 'write']),
      projectIds: [p1],
    });
  });

  it("recognizes { projectIds } expanded 3-rule vector with ['admin', 'read', 'write'] as mode 'projects'", () => {
    expect(summarizeObjectCap({ scopes: 'parent', objects: mkRules(['admin', 'read', 'write']) })).toEqual({
      mode: 'projects',
      rules: mkRules(['admin', 'read', 'write']),
      projectIds: [p1],
    });
  });

  it("classifies mixed verb sets across the 3 rules or ['read']-only as mode 'custom'", () => {
    const mixed = [
      { resourceType: 'project', selectorForm: 'exact', selectorIds: [p1], verbs: ['read', 'write'] },
      { resourceType: 'phase', selectorForm: 'all-in-project', selectorIds: [p1], verbs: ['admin', 'read', 'write'] },
      { resourceType: 'task', selectorForm: 'all-in-project', selectorIds: [p1], verbs: ['read', 'write'] },
    ];
    expect(summarizeObjectCap({ scopes: 'parent', objects: mixed }).mode).toBe('custom');
    expect(summarizeObjectCap({ scopes: 'parent', objects: mkRules(['read']) }).mode).toBe('custom');
  });
});

describe('POST /principals/me/connectors/:id/retire — self-retire own connector (cc4f503e)', () => {
  const SERVICE_ID = '99999999-9999-4999-8999-999999999999';
  let retireSpy: jest.SpyInstance;
  let auditSpy: jest.SpyInstance;

  beforeEach(() => {
    retireSpy = jest.spyOn(serviceRegistry, 'retireService').mockResolvedValue({
      id: SERVICE_ID,
      slug: 'laptop',
      name: 'Laptop',
      status: 'retired',
      decisionWakeEnabled: false,
    } as any);
    auditSpy = jest.spyOn(auditService, 'record').mockResolvedValue({} as any);
  });

  afterEach(() => {
    retireSpy.mockRestore();
    auditSpy.mockRestore();
  });

  it('requires only authenticated scope ceiling at scopeMap while /services/:id/retire stays services:admin', () => {
    expect(requiredScopeFor('POST', `/principals/me/connectors/${CONNECTOR}/retire`)).toBe('authenticated');
    expect(requiredScopeFor('POST', `/services/${SERVICE_ID}/retire`)).toBe('services:admin');
  });

  it('allows an ordinary non-root human owner login session to retire its own direct registry connector', async () => {
    actingPrincipalId = ALICE;
    actingRole = 'user';
    actingScopes = ['tasks:read', 'tasks:write'];
    actingAuthMethod = 'session';

    const response = await fetch(`${baseUrl}/principals/me/connectors/${CONNECTOR}/retire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"rev-123"' },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.success).toBe(true);
    expect(body.service.status).toBe('retired');

    expect(retireSpy).toHaveBeenCalledTimes(1);
    expect(retireSpy).toHaveBeenCalledWith(
      SERVICE_ID,
      'rev-123',
      ALICE,
      { dryRun: false },
      expect.objectContaining({ principalId: ALICE }),
    );
    const ownershipLookup = statements.find((s) => s.sql.includes('JOIN services s ON s.principal_id = p.id'));
    expect(ownershipLookup).toBeDefined();
    expect(ownershipLookup?.params).toEqual([CONNECTOR, ALICE]);
    expect(ownershipLookup?.sql).toContain('p.parent_principal_id = $2::uuid');
    expect(ownershipLookup?.sql).toContain("p.kind = 'service'");
    expect(ownershipLookup?.sql).toContain("s.kind = 'connector'");
  });

  it('conceals non-owned, missing, or non-registry connectors with 404 CONNECTOR_NOT_FOUND', async () => {
    actingPrincipalId = BOB;
    connectorRows = [];
    const response = await fetch(`${baseUrl}/principals/me/connectors/${CONNECTOR}/retire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(404);
    const body = await response.json() as any;
    expect(body.code).toBe('CONNECTOR_NOT_FOUND');
    expect(retireSpy).not.toHaveBeenCalled();
  });

  it('refuses bearer credentials with 403 SESSION_ONLY and non-UUID ids with 400 INVALID_PRINCIPAL_ID', async () => {
    actingAuthMethod = 'credential';
    const bearerRes = await fetch(`${baseUrl}/principals/me/connectors/${CONNECTOR}/retire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(bearerRes.status).toBe(403);
    expect(((await bearerRes.json()) as any).code).toBe('SESSION_ONLY');

    actingAuthMethod = 'session';
    const badIdRes = await fetch(`${baseUrl}/principals/me/connectors/not-a-uuid/retire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(badIdRes.status).toBe(400);
    expect(((await badIdRes.json()) as any).code).toBe('INVALID_PRINCIPAL_ID');
    expect(retireSpy).not.toHaveBeenCalled();
  });

  it('propagates ServiceRegistryError conflicts such as revision mismatch cleanly', async () => {
    retireSpy.mockRejectedValueOnce(new ServiceRegistryError(409, 'REVISION_MISMATCH', 'Service has changed'));
    const response = await fetch(`${baseUrl}/principals/me/connectors/${CONNECTOR}/retire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': 'stale-rev' },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(409);
    expect(((await response.json()) as any).code).toBe('REVISION_MISMATCH');
  });
});

describe('RELAYHAL-44: PATCH /principals/me/connectors/:id/device behind sharedAuthorizationMiddleware', () => {
  let authedServer: http.Server;
  let authedBaseUrl: string;
  let authActor: {
    principalId: string;
    role: string;
    authMethod: string;
    scopes: string[];
    sessionId: string | null;
    kind: 'human' | 'service' | 'agent';
    parentPrincipalId: string | null;
  };
  let deviceRow: Record<string, unknown> | null;
  let areaSpy: jest.SpyInstance;
  let auditSpy: jest.SpyInstance;
  let clientRelease: jest.Mock;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).principal = {
        id: authActor.principalId,
        handle: 'someone',
        kind: authActor.kind,
        role: authActor.role,
        parentPrincipalId: authActor.parentPrincipalId,
      };
      (req as any).userId = 'someone';
      (req as any).scopes = authActor.scopes;
      (req as any).authMethod = authActor.authMethod;
      (req as any).sessionId = authActor.sessionId;
      next();
    });
    app.use('/principals', sharedAuthorizationMiddleware, principalsRouter);
    authedServer = http.createServer(app);
    await new Promise<void>((resolve) => authedServer.listen(0, resolve));
    authedBaseUrl = `http://127.0.0.1:${(authedServer.address() as any).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => authedServer.close(() => resolve()));
  });

  beforeEach(() => {
    authActor = {
      principalId: ALICE,
      role: 'user',
      authMethod: 'session',
      scopes: scopesForRole('user'),
      sessionId: 'sess-alice',
      kind: 'human',
      parentPrincipalId: null,
    };
    deviceRow = {
      id: CONNECTOR,
      kind: 'service',
      parent_principal_id: ALICE,
      status: 'active',
      legacy_identity: false,
      bound_task_id: null,
      device_name: null,
      share_os_hostname: true,
    };
    areaSpy = jest.spyOn(toolRegistryService, 'isAreaAllowedForActor').mockResolvedValue(true);
    auditSpy = jest.spyOn(auditService, 'record').mockResolvedValue({} as any);
    clientRelease = jest.fn();
    (pool.connect as jest.Mock).mockResolvedValue({
      release: clientRelease,
      query: jest.fn(async (text: string, params?: unknown[]) => {
        const sql = String(text).replace(/\s+/g, ' ').trim();
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
        if (sql.includes('FROM principals') && sql.includes('FOR UPDATE')) {
          return { rows: deviceRow ? [deviceRow] : [] };
        }
        if (sql.startsWith('UPDATE principals SET device_name =')) {
          return { rows: [{ device_name: params?.[1] ?? null, share_os_hostname: params?.[2] ?? true }] };
        }
        throw new Error(`unexpected client sql: ${sql}`);
      }),
    });
  });

  afterEach(() => {
    areaSpy.mockRestore();
    auditSpy.mockRestore();
  });

  it('maps PATCH /principals/me/connectors/:id/device to authenticated above the /principals admin fallback', () => {
    expect(requiredScopeFor('PATCH', `/principals/me/connectors/${CONNECTOR}/device`)).toBe('authenticated');
    expect(requiredScopeFor('PATCH', `/principals/me/connectors/${CONNECTOR}/DEVICE/`)).toBe('authenticated');
  });

  it('allows a non-admin connector owner login session to save device settings', async () => {
    expect(authActor.scopes).not.toContain('principals:admin');
    expect(authActor.scopes).not.toContain('root');

    const res = await fetch(`${authedBaseUrl}/principals/me/connectors/${CONNECTOR}/device`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'Work Laptop', shareOsHostname: false }),
    });
    const body = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(body).toEqual({
      success: true,
      connectorId: CONNECTOR,
      deviceName: 'Work Laptop',
      shareOsHostname: false,
    });
    expect(auditSpy).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'connector.device.edit', resourceId: CONNECTOR }),
      expect.anything(),
    );
  });

  it('refuses another non-admin owner with 404 CONNECTOR_NOT_FOUND and exact refusal text', async () => {
    authActor = { ...authActor, principalId: BOB, sessionId: 'sess-bob' };
    const res = await fetch(`${authedBaseUrl}/principals/me/connectors/${CONNECTOR}/device`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'Stolen Device' }),
    });
    const body = (await res.json()) as any;
    expect(res.status).toBe(404);
    expect(body.code).toBe('CONNECTOR_NOT_FOUND');
    expect(body.error).toBe('Connector was not found under this Account');
  });

  it('refuses an administrator without ownership (admin status alone confers no edit rights) while allowing their own connector', async () => {
    authActor = {
      ...authActor,
      principalId: BOB,
      role: 'admin',
      scopes: [...scopesForRole('admin'), 'root'],
      sessionId: 'sess-admin',
    };
    const foreignRes = await fetch(`${authedBaseUrl}/principals/me/connectors/${CONNECTOR}/device`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'Admin Override' }),
    });
    const foreignBody = (await foreignRes.json()) as any;
    expect(foreignRes.status).toBe(404);
    expect(foreignBody.code).toBe('CONNECTOR_NOT_FOUND');
    expect(foreignBody.error).toBe('Connector was not found under this Account');

    deviceRow = { ...deviceRow!, parent_principal_id: BOB };
    const ownRes = await fetch(`${authedBaseUrl}/principals/me/connectors/${CONNECTOR}/device`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'Admin Own Laptop' }),
    });
    expect(ownRes.status).toBe(200);
    expect(((await ownRes.json()) as any).deviceName).toBe('Admin Own Laptop');
  });

  it('refuses revoked ownership (404 CONNECTOR_NOT_FOUND), retired/inactive connectors (409), and bearer tokens (403) with exact refusal messages', async () => {
    // Owner starts eligible (200), then ownership is revoked/reassigned away -> refused with exact text
    const initialOk = await fetch(`${authedBaseUrl}/principals/me/connectors/${CONNECTOR}/device`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'Before Revoke' }),
    });
    expect(initialOk.status).toBe(200);

    deviceRow = { ...deviceRow!, parent_principal_id: BOB };
    const revokedToOtherRes = await fetch(`${authedBaseUrl}/principals/me/connectors/${CONNECTOR}/device`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'After Reassign' }),
    });
    const revokedToOtherBody = (await revokedToOtherRes.json()) as any;
    expect(revokedToOtherRes.status).toBe(404);
    expect(revokedToOtherBody.code).toBe('CONNECTOR_NOT_FOUND');
    expect(revokedToOtherBody.error).toBe('Connector was not found under this Account');

    deviceRow = { ...deviceRow!, parent_principal_id: null };
    const revokedNullRes = await fetch(`${authedBaseUrl}/principals/me/connectors/${CONNECTOR}/device`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'After Unlink' }),
    });
    const revokedNullBody = (await revokedNullRes.json()) as any;
    expect(revokedNullRes.status).toBe(404);
    expect(revokedNullBody.code).toBe('CONNECTOR_NOT_FOUND');
    expect(revokedNullBody.error).toBe('Connector was not found under this Account');

    deviceRow = { ...deviceRow!, parent_principal_id: ALICE, status: 'disabled' };
    const retiredRes = await fetch(`${authedBaseUrl}/principals/me/connectors/${CONNECTOR}/device`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'Retired Box' }),
    });
    const retiredBody = (await retiredRes.json()) as any;
    expect(retiredRes.status).toBe(409);
    expect(retiredBody.code).toBe('CONNECTOR_NOT_ACTIVE');
    expect(retiredBody.error).toBe('Device settings can only be changed on an active Connector');

    authActor = { ...authActor, authMethod: 'credential', sessionId: null };
    const bearerRes = await fetch(`${authedBaseUrl}/principals/me/connectors/${CONNECTOR}/device`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'Bearer Box' }),
    });
    const bearerBody = (await bearerRes.json()) as any;
    expect(bearerRes.status).toBe(403);
    expect(bearerBody.code).toBe('OWNER_SESSION_REQUIRED');
    expect(bearerBody.error).toBe('A current stored login session of the owning human Account is required to update Connector device settings');
  });
});
