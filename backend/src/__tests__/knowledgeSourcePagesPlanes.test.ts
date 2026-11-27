/**
 * F14 Knowledge pages, owner rulings E548, E549, E574 and E537: the Sources
 * tab's two reads (the administrator source list and the per-source status
 * line) and the three knowledge source registration reads apply the same
 * audience rule on every plane.
 *
 *   dashboard  the Knowledge page and the Services page read with the session
 *              cookie;
 *   CLI login  the login JWT `relayhall login` caches (a login-session kind)
 *              reads the same routes (`relayhall knowledge-sources admin`,
 *              `knowledge-status`, `knowledge-source-registrations list|show|
 *              return-bundle`);
 *   REST       the routes themselves, which every plane calls;
 *   MCP and    an rh_ bearer (the MCP ingress admits only bearers; the CLI with
 *   CLI token  RELAYHALL_TOKEN). `relayhall_knowledge_statistics_get` with
 *              `source` composes the status route; its handler runs here over
 *              the same router, only the board transport seam is pointed at
 *              it. Owner ruling E612 adds the administrator list and the
 *              registration reads to MCP (relayhall_knowledge_source_*, K-C9)
 *              for an ADMINISTRATOR BEARER.
 *
 * The administrator view follows the person (owner ruling E612): an
 * administrator's session, her CLI login, her own Account credential (K-C13),
 * her Main Connector and a Connector holding services:admin (K-C4) read it;
 * every other bearer keeps the view E548 gave it. So:
 *   - the status line: an Account's session and its CLI login read the
 *     Account's own principal chain (E574), an administrator's the estate, and
 *     so does an administrator bearer; every other rh_ bearer, a root bearer of
 *     a non-administrator and an administrator's other Connector included,
 *     reads only its OWN principal's rows (E548), for a source of its own set
 *     that its own authority reads, and MCP returns REST's envelope unchanged;
 *   - the administrator list and the registration reads: an administrator's
 *     session, its CLI login and an administrator bearer read the same bytes;
 *     every other bearer is refused by the act's own code before anything is
 *     read (MCP and the CLI token alike);
 *   - the same concealed not-found, byte for byte, on every plane.
 *
 * The chain the administrator-bearer rule re-reads is the fixture's own
 * (`delegationService.resolveChain` answers the request's principal as the
 * store would), so a bearer is admitted or refused on its real shape, never
 * because a query failed. The real-store half is
 * knowledgeAdministratorBearerLive.test.ts.
 */
import express from 'express';
import http from 'http';

jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
jest.mock('../routes/knowledge', () => ({
  listQueryableSources: jest.fn(),
  knowledgeAssertionIssuer: jest.fn(() => 'https://board.example.test'),
}));
jest.mock('../mcp/rest', () => ({ ...jest.requireActual('../mcp/rest'), board: jest.fn() }));

import { pool } from '../db/connection';
import { knowledgeAssertionIssuer, listQueryableSources } from '../routes/knowledge';
import { board } from '../mcp/rest';
import { errorFromRest } from '../mcp/shape';
import { toolByName } from '../mcp/registry';
import { knowledgeSourceService } from '../services/KnowledgeSourceService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import * as administration from '../services/KnowledgeSourceAdministration';
import * as registrations from '../services/KnowledgeSourceRegistration';
import { knowledgeSourceAdministrationRouter, knowledgeSourceStatusRouter } from '../routes/knowledgeSourcePages';
import { knowledgeSourceRegistrationsRouter } from '../routes/knowledgeSourceRegistrations';
import { requiredScopeFor } from '../utils/scopeMap';
import { delegationService } from '../services/DelegationService';

const query = pool.query as jest.Mock;
const listQueryable = listQueryableSources as jest.Mock;
const boardMock = board as jest.Mock;

const NOTES_ID = '11111111-0000-4000-8000-0000000000a1';
const HIDDEN_ID = '33333333-0000-4000-8000-0000000000a3';
const UNKNOWN_ID = '44444444-0000-4000-8000-0000000000ff';
const ACCOUNT_ADMIN = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ACCOUNT_READER = 'cccccccc-3333-4333-8333-cccccccccccc';
const CONNECTOR = '0e0e0e0e-0000-4000-8000-00000000000e';
const RECORDED_AT = new Date('2026-01-05T10:00:00.000Z');
const source = (id: string, slug: string) => ({ id, slug, name: `Source ${slug}`, description: '', inProcess: false });

const SESSION = (role: string, principalId: string) => ({
  authMethod: 'session', scopes: ['knowledge-contents:read', 'services:read'], userId: `u-${role}`, sessionRole: role,
  principal: { id: principalId, handle: `u-${role}`, role, kind: 'human', status: 'active', parentPrincipalId: null },
});
const asCli = (who: Record<string, unknown>) => ({ ...who, authMethod: 'dashboard_jwt', sessionRole: null });
const CONNECTOR_SESSION = {
  authMethod: 'session', scopes: ['knowledge-contents:read', 'services:read'], userId: 'connector', sessionRole: null,
  principal: { id: CONNECTOR, handle: 'connector', role: 'user', kind: 'service', parentPrincipalId: ACCOUNT_READER },
};
/** The Account roles the fixture store holds. */
const ACCOUNT_ROLES: Record<string, string> = { [ACCOUNT_ADMIN]: 'admin', [ACCOUNT_READER]: 'user' };
/**
 * A Connector of the Account, with its verified chain. Its Account's role is
 * on the chain as the ingress resolves it. `main` appoints it the Account's
 * Main Connector in the fixture store.
 */
const bearerOf = (accountId: string, role: string, scopes = ['knowledge-contents:read', 'services:read'], main = false) => ({
  authMethod: 'principal_api_key', scopes, userId: 'connector', sessionRole: null, main,
  principal: { id: CONNECTOR, handle: 'connector', kind: 'service', status: 'active', parentPrincipalId: accountId, role },
  delegationLinks: [
    { principalId: CONNECTOR, kind: 'service', parentPrincipalId: accountId, role: null },
    { principalId: accountId, kind: 'human', parentPrincipalId: null, role: ACCOUNT_ROLES[accountId] ?? 'user' },
  ],
});
/** The administrator Account's own rh_ credential (K-C13): an administrator bearer (E612). */
const ACCOUNT_CREDENTIAL = {
  authMethod: 'principal_api_key', scopes: ['knowledge-contents:read', 'services:read'], userId: 'u-admin', sessionRole: null,
  principal: { id: ACCOUNT_ADMIN, handle: 'u-admin', kind: 'human', status: 'active', parentPrincipalId: null, role: 'admin' },
};
/** A non-administrator Account's own rh_ credential holding root: still a bearer, never the estate. */
const ROOT_BEARER = {
  authMethod: 'principal_api_key', scopes: ['root'], userId: 'u-reader', sessionRole: null,
  principal: { id: ACCOUNT_READER, handle: 'u-reader', kind: 'human', status: 'active', parentPrincipalId: null, role: 'user' },
};
/** The administrator's appointed Main Connector (K-C4): an administrator bearer (E612). */
const MAIN_BEARER = bearerOf(ACCOUNT_ADMIN, 'user', ['knowledge-contents:read', 'services:read'], true);
/** A bearer whose chain does not resolve to an Account (a broken link). */
const UNRESOLVED_BEARER = { ...bearerOf(ACCOUNT_READER, 'user'), delegationLinks: [{ principalId: CONNECTOR, kind: 'service', parentPrincipalId: ACCOUNT_READER }] };
const API_KEY = { authMethod: 'legacy_api_key', scopes: ['root'], userId: 'api-key', principal: undefined };

let auth: Record<string, unknown>;
let server: http.Server;
let baseUrl: string;
let pointAllowed: boolean;

type Answer = { status: number; text: string; body: any };

function request(path: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}${path}`, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let body: unknown = null;
        try { body = JSON.parse(text); } catch { body = null; }
        resolve({ status: res.statusCode ?? 0, text, body });
      });
    }).on('error', reject);
  });
}

beforeAll((done) => {
  const app = express();
  app.use((req, _res, next) => { Object.assign(req, auth); next(); });
  app.use('/knowledge-source-administration', knowledgeSourceAdministrationRouter);
  app.use('/knowledge-source-status', knowledgeSourceStatusRouter);
  app.use('/knowledge-source-registrations', knowledgeSourceRegistrationsRouter);
  server = app.listen(0, '127.0.0.1', () => {
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    done();
  });
});
afterAll((done) => { server.close(() => done()); });

const ADMIN_LIST = [{ id: NOTES_ID, slug: 'notes', name: 'Source notes', registrationOrigin: 'services', ownerPlane: null, registration: null }];
const SERVICE = { id: NOTES_ID, slug: 'notes', name: 'Source notes', status: 'published', currentDescriptorVersion: 1,
  knowledgeQueryEndpoint: 'https://notes.example.org/knowledge/search', knowledgeGetEndpoint: 'https://notes.example.org/knowledge/get',
  knowledgeWriteEndpoint: null, knowledgeAllowedNetworks: [], knowledgeCoreCredentialRef: 'knowledge-source/notes' };
const REGISTRATION_ROW = { service_id: NOTES_ID, certificate_sha256: 'ab'.repeat(32), fingerprint_confirmation: 'typed',
  confirmed_by: ACCOUNT_ADMIN, confirmed_at: RECORDED_AT, bundle_sha256: 'cd'.repeat(32), step_up_token_id: 'tok' };

beforeEach(() => {
  jest.restoreAllMocks();
  query.mockReset();
  listQueryable.mockReset();
  pointAllowed = true;
  query.mockImplementation(async (sql: string, params: unknown[]) => {
    // Rows that depend on the arm, so an answer shows whose rows it read: 9 for the estate,
    // 5 for an Account's own chain, 2 for one principal's own rows.
    const arm = /WITH RECURSIVE/.test(sql) ? 'account' : /caller_principal_id = \$3/.test(sql) ? 'principal' : 'estate';
    const n = arm === 'estate' ? 9 : arm === 'account' ? 5 : 2;
    void params;
    if (/FROM knowledge_search_audit|FROM knowledge_get_audit/.test(sql)) return { rows: [{ class: 'reached', n, last_at: RECORDED_AT }] };
    throw new Error(`unexpected query: ${sql}`);
  });
  jest.spyOn(knowledgeSourceService, 'listKnowledgeCapableSources').mockResolvedValue([source(NOTES_ID, 'notes'), source(HIDDEN_ID, 'hidden')] as never);
  jest.spyOn(authorizationRepository, 'authorizePoint').mockImplementation((async () => (
    { exists: true, allowed: pointAllowed, concealed: !pointAllowed })) as never);
  jest.spyOn(administration, 'listKnowledgeSourceAdministration').mockResolvedValue(ADMIN_LIST as never);
  jest.spyOn(registrations, 'listRegistrations').mockResolvedValue([{ service: SERVICE, registration: REGISTRATION_ROW }] as never);
  // E543: the built-in default connector's description, as the core derives it on a fresh install.
  jest.spyOn(registrations, 'deriveDefaultKnowledgeConnector').mockResolvedValue(registrations.defaultKnowledgeConnectorView({ service: null }) as never);
  jest.spyOn(registrations, 'readRegistration').mockImplementation((async (id: string) => (
    id === NOTES_ID ? { service: SERVICE, registration: REGISTRATION_ROW } : null)) as never);
  jest.spyOn(registrations, 'buildReturnBundle').mockReturnValue({ schemaVersion: 'rh.knowledge-source.return-bundle/1', serviceId: NOTES_ID } as never);
  listQueryable.mockResolvedValue([source(NOTES_ID, 'notes')]);
  (knowledgeAssertionIssuer as jest.Mock).mockReturnValue('https://board.example.test');
  // The store's chain for the request's principal: what the administrator-bearer rule re-reads (E612).
  jest.spyOn(delegationService, 'resolveChain').mockImplementation((async (principalId: string) => {
    const who = auth as { main?: boolean; principal?: { id: string; parentPrincipalId: string | null } };
    const link = (id: string, kind: string, parent: string | null, extra: Record<string, unknown> = {}) => ({
      principalId: id, kind, role: kind === 'human' ? (ACCOUNT_ROLES[id] ?? 'user') : null, status: 'active',
      parentPrincipalId: parent, boundTaskId: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 1,
      ownerControlAccountId: null, ...extra,
    });
    const parent = who.principal?.parentPrincipalId ?? null;
    if (!parent) return { alive: true, deadReason: null, links: [link(principalId, 'human', null)] };
    return { alive: true, deadReason: null, links: [
      link(principalId, 'service', parent, { ownerControlAccountId: who.main ? parent : null }), link(parent, 'human', null)] };
  }) as never);
  // The MCP board seam, pointed at the same router with the same caller: a 2xx is the envelope, anything else the tool error.
  boardMock.mockReset();
  boardMock.mockImplementation(async (ctx: { toolName: string }, call: { method: string; path: string; requiredScope?: string }) => {
    expect(call.method).toBe('GET');
    const answer = await request(call.path);
    if (answer.status >= 200 && answer.status < 300) return answer.body;
    throw errorFromRest(ctx.toolName, answer.status, answer.body, call.requiredScope);
  });
});

async function as(who: Record<string, unknown>, path: string) { auth = who; return request(path); }
/** One MCP tools/call through the tool's own handler: its answer text, or its error message. */
async function mcp(who: Record<string, unknown>, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  auth = who;
  try {
    return { text: await toolByName(name)!.handler(args, { authorization: 'Bearer rh_dev_fixture', toolName: name }), isError: false };
  } catch (e) {
    return { text: (e as Error).message, isError: true };
  }
}
const status = (id: string) => `/knowledge-source-status/${id}`;
/** The tool's detailed answer: asserted to be the JSON envelope before it is read, so a concise answer fails at an assertion. */
function detailedOf(text: string): any {
  expect(text.trimStart().startsWith('{')).toBe(true);
  return JSON.parse(text);
}
/** The answer without the window start, which moves with the clock between two reads. */
const figures = (body: any) => { const { windowStart, ...rest } = body ?? {}; void windowStart; return rest; };
const statusTool = (who: Record<string, unknown>, id: string, detailed = true) =>
  mcp(who, 'relayhall_knowledge_statistics_get', { source: id, ...(detailed ? { response_format: 'detailed' } : {}) });

describe('(P) the status line: the same audience rule on every plane (E548, E574, E537)', () => {
  it("a person: the dashboard and the CLI login read the Account's own chain; its bearer (MCP, the CLI token) its own principal's, and MCP is REST's envelope", async () => {
    const dashboard = await as(SESSION('user', ACCOUNT_READER), status(NOTES_ID));
    const cli = await as(asCli(SESSION('user', ACCOUNT_READER)), status(NOTES_ID));
    const bearer = await as(bearerOf(ACCOUNT_READER, 'user'), status(NOTES_ID));
    const tool = await statusTool(bearerOf(ACCOUNT_READER, 'user'), NOTES_ID);
    expect(dashboard.status).toBe(200);
    expect(figures(cli.body)).toEqual(figures(dashboard.body));
    expect([dashboard.body.audience, dashboard.body.reached.searches]).toEqual(['own', 5]);
    expect([bearer.status, bearer.body.audience, bearer.body.reached.searches]).toEqual([200, 'own', 2]);
    expect(tool.isError).toBe(false);
    expect(figures(detailedOf(tool.text))).toEqual(figures(bearer.body));
  });

  it("an administrator: the dashboard, the CLI login, her own credential and her Main read the estate (E612); her other Connector and a non-administrator's root bearer never do", async () => {
    const dashboard = await as(SESSION('admin', ACCOUNT_ADMIN), status(HIDDEN_ID));
    const cli = await as(asCli(SESSION('admin', ACCOUNT_ADMIN)), status(HIDDEN_ID));
    expect(figures(cli.body)).toEqual(figures(dashboard.body));
    expect([dashboard.body.audience, dashboard.body.reached.searches]).toEqual(['estate', 9]);
    for (const who of [ACCOUNT_CREDENTIAL, MAIN_BEARER]) {
      const estate = await as(who, status(HIDDEN_ID));
      const tool = await mcp(who, 'relayhall_knowledge_source_status_get', { source: HIDDEN_ID, response_format: 'detailed' });
      expect(figures(estate.body)).toEqual(figures(dashboard.body));
      expect(figures(detailedOf(tool.text))).toEqual(figures(dashboard.body));
    }
    for (const who of [bearerOf(ACCOUNT_ADMIN, 'admin'), ROOT_BEARER]) {
      const own = await as(who, status(NOTES_ID));
      const tool = await statusTool(who, NOTES_ID);
      expect([own.status, own.body.audience, own.body.reached.searches]).toEqual([200, 'own', 2]);
      expect(figures(detailedOf(tool.text))).toEqual(figures(own.body));
      // The estate's own source, outside the bearer's set, is the concealed not-found, never the estate.
      const hidden = await as(who, status(HIDDEN_ID));
      expect([hidden.status, hidden.body.code]).toEqual([404, 'KNOWLEDGE_SOURCE_NOT_FOUND']);
    }
  });

  it("an administrator bearer addresses the administrator set as her session does: without knowledge-contents:read, and for a source her own list does not name (E612)", async () => {
    const narrowMain = bearerOf(ACCOUNT_ADMIN, 'user', ['services:read'], true);
    const session = await as(SESSION('admin', ACCOUNT_ADMIN), status(HIDDEN_ID));
    pointAllowed = false;
    const main = await as(narrowMain, status(HIDDEN_ID));
    expect([main.status, main.body.audience]).toEqual([200, 'estate']);
    expect(figures(main.body)).toEqual(figures(session.body));
    expect(listQueryable).not.toHaveBeenCalled();
  });

  it("a bearer that is not an administrator bearer reads its OWN principal's rows only: never its Account's chain, never the estate", async () => {
    for (const who of [bearerOf(ACCOUNT_READER, 'user'), bearerOf(ACCOUNT_ADMIN, 'admin'), ROOT_BEARER]) {
      query.mockClear();
      await as(who, status(NOTES_ID));
      const audit = query.mock.calls.filter(([sql]) => /knowledge_(search|get)_audit/.test(String(sql)));
      expect(audit).toHaveLength(2);
      const own = String((who.principal as { id: string }).id);
      for (const [sql, params] of audit) {
        expect(String(sql)).toContain('caller_principal_id = $3');
        expect(String(sql)).not.toContain('WITH RECURSIVE');
        expect(params).toEqual([NOTES_ID, expect.any(Date), own]);
      }
    }
    expect(knowledgeSourceService.listKnowledgeCapableSources).not.toHaveBeenCalled();
  });

  it("a session that resolved to a Connector reads only its own principal's rows, never its Account's chain", async () => {
    const own = await as(CONNECTOR_SESSION, status(NOTES_ID));
    expect([own.status, own.body.audience, own.body.reached.searches]).toEqual([200, 'own', 2]);
    for (const [sql, params] of query.mock.calls) {
      expect(String(sql)).not.toContain('WITH RECURSIVE');
      expect(params).toContain(CONNECTOR);
      expect(params).not.toContain(ACCOUNT_READER);
    }
  });

  it('conceals a source outside the viewer\'s set with one 404 on every plane: dashboard, CLI login, bearer and MCP alike', async () => {
    const answers: Answer[] = [];
    const tools: string[] = [];
    for (const id of [HIDDEN_ID, UNKNOWN_ID, 'not-a-uuid']) {
      answers.push(await as(SESSION('user', ACCOUNT_READER), status(id)));
      answers.push(await as(asCli(SESSION('user', ACCOUNT_READER)), status(id)));
      answers.push(await as(bearerOf(ACCOUNT_READER, 'user'), status(id)));
      const tool = await statusTool(bearerOf(ACCOUNT_READER, 'user'), id);
      expect(tool.isError).toBe(true);
      tools.push(tool.text);
    }
    expect(new Set(answers.map((a) => a.status))).toEqual(new Set([404]));
    expect(new Set(answers.map((a) => a.text)).size).toBe(1);
    expect(new Set(tools).size).toBe(1);
    expect(tools[0]).toContain('(HTTP 404) [KNOWLEDGE_SOURCE_NOT_FOUND]');
    expect(query).not.toHaveBeenCalled();
  });

  it("a bearer's OWN authority decides at the point: a source it cannot GET at /services/{id} is the same 404", async () => {
    const readable = await as(bearerOf(ACCOUNT_READER, 'user'), status(HIDDEN_ID));
    pointAllowed = false;
    const concealed = await as(bearerOf(ACCOUNT_READER, 'user'), status(NOTES_ID));
    const tool = await statusTool(bearerOf(ACCOUNT_READER, 'user'), NOTES_ID);
    expect([concealed.status, concealed.text]).toEqual([404, readable.text]);
    expect(tool.text).toContain('(HTTP 404) [KNOWLEDGE_SOURCE_NOT_FOUND]');
    expect(authorizationRepository.authorizePoint).toHaveBeenCalledWith(expect.objectContaining({ principalId: CONNECTOR }), 'service', NOTES_ID, 'read');
    expect(query).not.toHaveBeenCalled();
  });

  it('a bearer that may not READ its own source list (no knowledge-contents:read) addresses no source: the same 404, nothing listed', async () => {
    const narrow = bearerOf(ACCOUNT_READER, 'user', ['services:read']);
    const answer = await as(narrow, status(NOTES_ID));
    const hidden = await as(narrow, status(HIDDEN_ID));
    expect([answer.status, answer.text]).toEqual([404, hidden.text]);
    expect(listQueryable).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses a bearer whose chain does not resolve, and the legacy API key, before any read', async () => {
    const unresolved = await as(UNRESOLVED_BEARER, status(NOTES_ID));
    expect([unresolved.status, unresolved.body.code]).toEqual([403, 'PRINCIPAL_REQUIRED']);
    for (const id of [NOTES_ID, HIDDEN_ID, 'not-a-uuid']) {
      const refused = await as(API_KEY, status(id));
      expect({ id, status: refused.status, code: refused.body?.code }).toEqual({ id, status: 403, code: 'KNOWLEDGE_SOURCE_STATUS_REQUIRES_SESSION' });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('lets no request parameter choose the arm: a bearer asking for the estate or another principal still reads its own rows', async () => {
    const own = await as(bearerOf(ACCOUNT_ADMIN, 'admin'), `${status(NOTES_ID)}?audience=estate&account=${ACCOUNT_ADMIN}&callerPrincipalId=${ACCOUNT_ADMIN}`);
    expect([own.body.audience, own.body.reached.searches]).toEqual(['own', 2]);
    for (const [, params] of query.mock.calls) expect(params).not.toContain(ACCOUNT_ADMIN);
  });

  it('the MCP concise answer names the audience and the counts the route returned', async () => {
    const tool = await statusTool(bearerOf(ACCOUNT_READER, 'user'), NOTES_ID, false);
    expect(tool.text).toContain(`source: ${NOTES_ID}`);
    expect(tool.text).toContain('audience: own');
    expect(tool.text).toContain(`reached: 2 searches, 2 gets; newest ${RECORDED_AT.toISOString()}`);
  });
});

describe('(A) the administrator source list: administrators on every plane, on a session or an administrator credential (E548, E612)', () => {
  it('an administrator session and its CLI login read the same bytes', async () => {
    const dashboard = await as(SESSION('admin', ACCOUNT_ADMIN), '/knowledge-source-administration');
    const cli = await as(asCli(SESSION('admin', ACCOUNT_ADMIN)), '/knowledge-source-administration');
    expect(dashboard.status).toBe(200);
    expect(cli.text).toBe(dashboard.text);
    expect(dashboard.body.sources).toEqual(ADMIN_LIST);
  });

  it("refuses every bearer that is not an administrator bearer (an administrator's other Connector, a non-administrator's root bearer, a reader's Connector: MCP's and the CLI token's plane) by the act's code, before any read", async () => {
    for (const who of [bearerOf(ACCOUNT_ADMIN, 'admin'), ROOT_BEARER, bearerOf(ACCOUNT_READER, 'user')]) {
      const rest = await as(who, '/knowledge-source-administration');
      expect([rest.status, rest.body.code]).toEqual([403, 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_SESSION']);
    }
    expect(administration.listKnowledgeSourceAdministration).not.toHaveBeenCalled();
  });

  it('her own credential and her Main read the bytes her session reads, on REST and over MCP (E612)', async () => {
    const dashboard = await as(SESSION('admin', ACCOUNT_ADMIN), '/knowledge-source-administration');
    for (const who of [ACCOUNT_CREDENTIAL, MAIN_BEARER]) {
      const rest = await as(who, '/knowledge-source-administration');
      const tool = await mcp(who, 'relayhall_knowledge_source_administration_list', { response_format: 'detailed' });
      expect(rest.text).toBe(dashboard.text);
      expect(tool.isError).toBe(false);
      expect(JSON.parse(tool.text)).toEqual(dashboard.body);
    }
  });

  it('a non-administrator session and its CLI login are refused alike', async () => {
    const dashboard = await as(SESSION('user', ACCOUNT_READER), '/knowledge-source-administration');
    const cli = await as(asCli(SESSION('user', ACCOUNT_READER)), '/knowledge-source-administration');
    expect([dashboard.status, dashboard.body.code]).toEqual([403, 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_ADMINISTRATOR']);
    expect(cli.text).toBe(dashboard.text);
  });
});

describe('(R) the three registration reads: administrators on every plane, on a session or an administrator credential (E549, E612)', () => {
  const paths = [
    '/knowledge-source-registrations',
    `/knowledge-source-registrations/${NOTES_ID}`,
    `/knowledge-source-registrations/${NOTES_ID}/return-bundle`,
  ];

  it('an administrator session and its CLI login read the same bytes, read by read', async () => {
    for (const path of paths) {
      const dashboard = await as(SESSION('admin', ACCOUNT_ADMIN), path);
      const cli = await as(asCli(SESSION('admin', ACCOUNT_ADMIN)), path);
      expect({ path, status: dashboard.status }).toEqual({ path, status: 200 });
      expect({ path, text: cli.text }).toEqual({ path, text: dashboard.text });
    }
  });

  it('her own credential and her Main read the bytes her session reads, read by read, on REST and over MCP (E612)', async () => {
    const tools: Record<string, [string, Record<string, unknown>]> = {
      [paths[0]]: ['relayhall_knowledge_source_registration_list', { response_format: 'detailed' }],
      [paths[1]]: ['relayhall_knowledge_source_registration_get', { source: NOTES_ID, response_format: 'detailed' }],
      [paths[2]]: ['relayhall_knowledge_source_return_bundle_get', { source: NOTES_ID }],
    };
    for (const path of paths) {
      const dashboard = await as(SESSION('admin', ACCOUNT_ADMIN), path);
      for (const who of [ACCOUNT_CREDENTIAL, MAIN_BEARER]) {
        const rest = await as(who, path);
        const [name, args] = tools[path];
        const tool = await mcp(who, name, args);
        expect({ path, text: rest.text }).toEqual({ path, text: dashboard.text });
        expect({ path, isError: tool.isError, body: JSON.parse(tool.text) }).toEqual({ path, isError: false, body: dashboard.body });
      }
    }
  });

  it('the MCP return bundle refuses by name rather than hand over a placeholder issuer (no declared public API URL)', async () => {
    jest.spyOn(registrations, 'buildReturnBundle').mockReturnValue({ schemaVersion: 'rh.knowledge-source.return-bundle/1', serviceId: NOTES_ID, issuer: 'http://in-process.mcp.invalid/api' } as never);
    const tool = await mcp(MAIN_BEARER, 'relayhall_knowledge_source_return_bundle_get', { source: NOTES_ID });
    expect(tool.isError).toBe(true);
    expect(tool.text).toContain('RETURN_BUNDLE_ISSUER_UNKNOWN');
    expect(tool.text).not.toContain(NOTES_ID);
  });

  it('refuses every bearer that is not an administrator bearer by the act code, read by read, before any read', async () => {
    for (const who of [bearerOf(ACCOUNT_ADMIN, 'admin'), ROOT_BEARER]) {
      for (const path of paths) {
        const refused = await as(who, path);
        expect({ path, status: refused.status, code: refused.body?.code }).toEqual({ path, status: 403, code: 'KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION' });
      }
    }
    expect(registrations.listRegistrations).not.toHaveBeenCalled();
    expect(registrations.readRegistration).not.toHaveBeenCalled();
  });

  it('answers the same not-found to the dashboard and the CLI login for a Service never registered', async () => {
    const dashboard = await as(SESSION('admin', ACCOUNT_ADMIN), `/knowledge-source-registrations/${UNKNOWN_ID}`);
    const cli = await as(asCli(SESSION('admin', ACCOUNT_ADMIN)), `/knowledge-source-registrations/${UNKNOWN_ID}/return-bundle`);
    expect([dashboard.status, dashboard.body.code, cli.text]).toEqual([404, 'REGISTRATION_NOT_FOUND', dashboard.text]);
  });
});

describe('(S) the MCP surface composes exactly these routes, under real ceilings', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const registry: string = require('fs').readFileSync(require('path').join(__dirname, '..', 'mcp', 'registry.ts'), 'utf8');

  it('the status line and the administrator list have a services:read ceiling in the scope map, as the status tool declares', () => {
    expect(requiredScopeFor('GET', `/knowledge-source-status/${NOTES_ID}`)).toBe('services:read');
    expect(requiredScopeFor('GET', '/knowledge-source-administration')).toBe('services:read');
    expect(toolByName('relayhall_knowledge_statistics_get')!.scope).toBe('services:read');
  });

  it('the MCP tools compose the administrator list and the three registration reads as GETs only: no write, no certificate replacement (E549, E612 K-C10)', () => {
    expect(registry).not.toMatch(/method:\s*'(POST|PUT|PATCH|DELETE)',\s*path:\s*['`]\/knowledge-source-(registrations|administration)/);
    for (const name of ['relayhall_knowledge_source_administration_list', 'relayhall_knowledge_source_registration_list',
      'relayhall_knowledge_source_registration_get', 'relayhall_knowledge_source_return_bundle_get', 'relayhall_knowledge_source_status_get']) {
      expect({ name, scope: toolByName(name)!.scope, readOnly: toolByName(name)!.readOnly }).toEqual({ name, scope: 'services:read', readOnly: true });
    }
    expect(requiredScopeFor('GET', '/knowledge-source-registrations')).toBe('services:read');
    expect(requiredScopeFor('GET', `/knowledge-source-registrations/${NOTES_ID}/return-bundle`)).toBe('services:read');
    expect(requiredScopeFor('POST', '/knowledge-source-registrations')).toBe('authenticated');
  });

  it('the status tool refuses a missing, empty or non-string source as a missing argument, before any call, never the root ceiling', async () => {
    for (const source of ['', '   ', 42, null, true, { id: NOTES_ID }]) {
      boardMock.mockClear();
      const tool = await mcp(bearerOf(ACCOUNT_READER, 'user'), 'relayhall_knowledge_statistics_get', { source, response_format: 'detailed' });
      expect({ source, isError: tool.isError, text: tool.text }).toEqual({ source, isError: true, text: 'Missing argument: source. Send it as a string.' });
      expect(boardMock).not.toHaveBeenCalled();
    }
  });

  it('the status tool passes the id as typed, percent-encoded, so a malformed id meets the route\'s own 404', async () => {
    await statusTool(bearerOf(ACCOUNT_READER, 'user'), 'a/../b c');
    expect(boardMock.mock.calls[0][1]).toEqual({ method: 'GET', path: '/knowledge-source-status/a%2F..%2Fb%20c', requiredScope: 'services:read' });
  });
});
