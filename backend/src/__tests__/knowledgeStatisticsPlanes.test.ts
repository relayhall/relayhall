/**
 * F14 Knowledge pages, slice F14-3c, owner ruling E537 (every user-facing
 * function on every plane, with the same authority): the status panel's
 * recorded figures apply design section 3.4's audience rule identically on each
 * plane that carries them.
 *
 *   dashboard  the status panel reads with the session cookie;
 *   CLI        `relayhall knowledge-statistics` reads with the login JWT that
 *              `relayhall login` caches (a login-session kind), or with an rh_
 *              token in RELAYHALL_TOKEN, which is the bearer plane below;
 *   REST       the route itself, which all of them call;
 *   MCP        `relayhall_knowledge_statistics_get` composes the same route with
 *              the caller's rh_ bearer.
 *
 * The estate is a login-session view only (a parented identity has no
 * administrator arm): a bearer reads the rows of its OWN principal, over its own
 * source set. So the same allow and the same refusal on every plane: an
 * administrator's session and its CLI login read the estate while a bearer of
 * the same Account reads its own rows; a person with no standing reads, on the
 * dashboard and through the CLI login alike, its own rows AND those of its own
 * Connectors and Agents (owner ruling E563), and its bearer (MCP, the CLI
 * token) only its own; the legacy API key is refused alike; a bearer without
 * the ceiling scope is refused by the scope map the MCP tool declares.
 */
import express from 'express';
import http from 'http';

jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
jest.mock('../routes/knowledge', () => ({ listQueryableSources: jest.fn() }));

import { pool } from '../db/connection';
import { listQueryableSources } from '../routes/knowledge';
import { knowledgeSourceService } from '../services/KnowledgeSourceService';
import { knowledgeStatisticsRouter } from '../routes/knowledgeStatistics';
import { requiredScopeFor, scopesSatisfy } from '../utils/scopeMap';
import { delegationService } from '../services/DelegationService';

const query = pool.query as jest.Mock;
const listQueryable = listQueryableSources as jest.Mock;

const NOTES_ID = '11111111-0000-4000-8000-0000000000a1';
const HIDDEN_ID = '33333333-0000-4000-8000-0000000000a3';
const ACCOUNT_ADMIN = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ACCOUNT_READER = 'cccccccc-3333-4333-8333-cccccccccccc';
const CONNECTOR = '0e0e0e0e-0000-4000-8000-00000000000e';
const source = (id: string, slug: string) => ({ id, slug, name: `Source ${slug}`, description: '', inProcess: false });

const SESSION = (role: string, principalId: string) => ({
  authMethod: 'session', scopes: ['knowledge-contents:read'], userId: `u-${role}`, sessionRole: role,
  principal: { id: principalId, handle: `u-${role}`, role, kind: 'human', parentPrincipalId: null },
});
const asCli = (who: Record<string, unknown>) => ({ ...who, authMethod: 'dashboard_jwt', sessionRole: null });
const ACCOUNT_ROLES: Record<string, string> = { [ACCOUNT_ADMIN]: 'admin', [ACCOUNT_READER]: 'user' };
/** A Connector of the Account, its Account's role on the chain; `main` appoints it the Account's Main (E612). */
const bearerOf = (accountId: string, role: string, main = false) => ({
  authMethod: 'principal_api_key', scopes: ['knowledge-contents:read', 'services:read'], userId: 'connector', sessionRole: null, main,
  principal: { id: CONNECTOR, handle: 'connector', kind: 'service', status: 'active', parentPrincipalId: accountId, role },
  delegationLinks: [
    { principalId: CONNECTOR, kind: 'service', parentPrincipalId: accountId, role: null },
    { principalId: accountId, kind: 'human', parentPrincipalId: null, role: ACCOUNT_ROLES[accountId] ?? 'user' },
  ],
});
const API_KEY = { authMethod: 'legacy_api_key', scopes: ['root'], userId: 'api-key', principal: undefined };

let auth: Record<string, unknown>;
let server: http.Server;
let baseUrl: string;

beforeAll((done) => {
  const app = express();
  app.use((req, _res, next) => { Object.assign(req, auth); next(); });
  app.use('/knowledge-source-statistics', knowledgeStatisticsRouter);
  server = app.listen(0, '127.0.0.1', () => {
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    done();
  });
});
afterAll((done) => { server.close(() => done()); });

beforeEach(() => {
  jest.restoreAllMocks();
  query.mockReset();
  listQueryable.mockReset();
  query.mockImplementation(async (sql: string, params: unknown[]) => {
    // Rows that depend on the principal filter, so an answer shows whose rows it read: the estate 9, a
    // Connector's own 2, an Account's own 4, and an Account's subtree (its own 4 and its Connector's 2) 6.
    const last = String((params as unknown[])[(params as unknown[]).length - 1]);
    const n = /caller_principal_id IN \(WITH RECURSIVE subtree/.test(sql) ? (last === CONNECTOR ? 2 : 6)
      : /caller_principal_id = \$/.test(sql) ? (last === CONNECTOR ? 2 : 4) : 9;
    if (/to_char/.test(sql)) return { rows: [{ day: new Date().toISOString().slice(0, 10), n }] };
    if (/jsonb_array_elements/.test(sql)) return { rows: [{ source_id: NOTES_ID, class: 'reached', n }] };
    if (/FROM knowledge_get_audit/.test(sql)) return { rows: [] };
    throw new Error(`unexpected query: ${sql}`);
  });
  jest.spyOn(knowledgeSourceService, 'listKnowledgeCapableSources').mockResolvedValue([source(NOTES_ID, 'notes'), source(HIDDEN_ID, 'hidden')] as never);
  listQueryable.mockResolvedValue([source(NOTES_ID, 'notes')]);
  // The store's chain for a Connector bearer: what the administrator-bearer rule re-reads (E612).
  jest.spyOn(delegationService, 'resolveChain').mockImplementation((async (principalId: string) => {
    const who = auth as { main?: boolean; principal?: { parentPrincipalId?: string | null } };
    const account = String(who.principal?.parentPrincipalId ?? '');
    const link = (id: string, kind: string, parent: string | null, extra: Record<string, unknown> = {}) => ({
      principalId: id, kind, role: kind === 'human' ? (ACCOUNT_ROLES[id] ?? 'user') : null, status: 'active',
      parentPrincipalId: parent, boundTaskId: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 1,
      ownerControlAccountId: null, ...extra,
    });
    return { alive: true, deadReason: null, links: [
      link(principalId, 'service', account, { ownerControlAccountId: who.main ? account : null }), link(account, 'human', null)] };
  }) as never);
});

function get(): Promise<{ status: number; text: string; body: any }> {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}/knowledge-source-statistics`, (res) => {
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
async function as(who: Record<string, unknown>) { auth = who; return get(); }
const today = (answer: { body: any }) => answer.body.days[answer.body.days.length - 1].queries;

describe('(P) every plane applies the audience rule identically (owner ruling E537)', () => {
  it("an administrator: the dashboard and the CLI login read the estate; the Account's bearer (MCP, the CLI token) only its own rows", async () => {
    const dashboard = await as(SESSION('admin', ACCOUNT_ADMIN));
    const cli = await as(asCli(SESSION('admin', ACCOUNT_ADMIN)));
    const mcp = await as(bearerOf(ACCOUNT_ADMIN, 'admin'));
    expect({ status: cli.status, text: cli.text }).toEqual({ status: dashboard.status, text: dashboard.text });
    expect([dashboard.body.audience, today(dashboard)]).toEqual(['estate', 9]);
    expect(dashboard.body.sources.map((s: any) => s.sourceId)).toEqual([NOTES_ID, HIDDEN_ID]);
    expect([mcp.body.audience, today(mcp)]).toEqual(['own', 2]);
    expect(mcp.body.sources.map((s: any) => s.sourceId)).toEqual([NOTES_ID]);
  });

  it("an administrator's Main (owner ruling E612) reads the estate exactly as her session does; her other Connector does not", async () => {
    const dashboard = await as(SESSION('admin', ACCOUNT_ADMIN));
    const main = await as(bearerOf(ACCOUNT_ADMIN, 'user', true));
    expect({ status: main.status, text: main.text }).toEqual({ status: dashboard.status, text: dashboard.text });
    const plain = await as(bearerOf(ACCOUNT_ADMIN, 'user'));
    expect([plain.body.audience, today(plain)]).toEqual(['own', 2]);
  });

  it('a person with no standing: the dashboard and the CLI read the Account\'s subtree (E563), its bearer its own principal\'s, over the same source set', async () => {
    const dashboard = await as(SESSION('user', ACCOUNT_READER));
    const cli = await as({ ...SESSION('user', ACCOUNT_READER), authMethod: 'dashboard_jwt' });
    const mcp = await as(bearerOf(ACCOUNT_READER, 'user'));
    expect({ status: cli.status, text: cli.text }).toEqual({ status: dashboard.status, text: dashboard.text });
    expect([dashboard.body.audience, today(dashboard)]).toEqual(['own', 6]);
    expect([mcp.body.audience, today(mcp)]).toEqual(['own', 2]);
    expect(mcp.body.sources.map((s: any) => s.sourceId)).toEqual(dashboard.body.sources.map((s: any) => s.sourceId));
    expect(mcp.text).not.toContain(HIDDEN_ID);
  });

  it('refuses the legacy API key alike, before any read', async () => {
    const refused = await as(API_KEY);
    expect({ status: refused.status, code: refused.body.code }).toEqual({ status: 403, code: 'KNOWLEDGE_STATISTICS_REQUIRES_SESSION' });
    expect(query).not.toHaveBeenCalled();
  });

  it('the MCP tool composes exactly this route and declares the scope the route ceiling enforces on every plane', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { MCP_TOOLS } = require('../mcp/registry');
    const tools = MCP_TOOLS.filter((tool: { name: string }) => tool.name === 'relayhall_knowledge_statistics_get');
    expect(tools).toHaveLength(1);
    expect(tools[0].scope).toBe(requiredScopeFor('GET', '/knowledge-source-statistics'));
    expect(scopesSatisfy(['tasks:read'], tools[0].scope)).toBe(false);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const registry: string = require('fs').readFileSync(require('path').join(__dirname, '..', 'mcp', 'registry.ts'), 'utf8');
    expect(registry.match(/path: '\/knowledge-source-statistics'/g)).toHaveLength(1);
  });
});
