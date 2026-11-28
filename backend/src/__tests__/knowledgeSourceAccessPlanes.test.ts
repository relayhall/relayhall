/**
 * F14 Knowledge pages, slice F14-3b, owner ruling E537 (every user-facing
 * function on every plane, with the same authority): the Access read applies
 * C4 identically on each plane that carries it.
 *
 *   dashboard  the Knowledge page's Access tab reads with the session cookie;
 *   CLI        `relayhall knowledge-access` reads with the login JWT that
 *              `relayhall login` caches (a login-session kind);
 *   REST       the route itself, which both of the above call;
 *   MCP        `relayhall_knowledge_access_get` composes the same route with the
 *              caller's rh_ bearer (owner ruling E548). The CLI also accepts an
 *              rh_ token in RELAYHALL_TOKEN, which is this same bearer plane.
 *
 * The administrator view is a login-session view only (a parented identity has
 * no administrator arm): a bearer gets at most the owner view through its own
 * authority. So the same allow and the same concealed not-found, byte for byte,
 * for a Project owner and a person with no standing on every plane; for an
 * administrator the session planes agree and the bearer plane answers exactly
 * what that Account answers WITHOUT the administrator arm (the stated omission).
 * Over a source they may address, a hidden one, an unknown id, the board source
 * and a malformed id. The fixtures are knowledgeSourceAccess.test.ts's.
 */
import express from 'express';
import http from 'http';

jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
jest.mock('../routes/knowledge', () => ({ listQueryableSources: jest.fn() }));

import { pool } from '../db/connection';
import { listQueryableSources } from '../routes/knowledge';
import { knowledgeSourceService } from '../services/KnowledgeSourceService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { changeRequestService } from '../services/ChangeRequestService';
import { knowledgeSharedWriterService } from '../services/KnowledgeSharedWriterService';
import { principalService } from '../services/PrincipalService';
import { recordLifecycleSelection, type LifecycleExportConfig } from '../services/KnowledgeLifecycleExporter';
import { knowledgeSourceAccessRouter, knowledgeSourceStatusRouter } from '../routes/knowledgeSourcePages';


const query = pool.query as jest.Mock;
const listQueryable = listQueryableSources as jest.Mock;

const BOARD_ID = '00000000-0000-4000-8000-0000000000b0';
const SOURCE_ID = '11111111-0000-4000-8000-0000000000a1';
const HIDDEN_ID = '33333333-0000-4000-8000-0000000000a3';
const UNKNOWN_ID = '44444444-0000-4000-8000-0000000000a4';
const ACCOUNT_ADMIN = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ACCOUNT_OWNER = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const ACCOUNT_READER = 'cccccccc-3333-4333-8333-cccccccccccc';
const ACCOUNT_OUTSIDE = 'dddddddd-4444-4444-8444-dddddddddddd';
const GROUP_RELEVANT = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';
const P_OWNED = '0a0a0a0a-0000-4000-8000-00000000000a';
const P_OTHER = '0b0b0b0b-0000-4000-8000-00000000000b';
const APPROVAL_APPLIED = '0c0c0c0c-0000-4000-8000-00000000000c';
const APPROVAL_STALLED = '0d0d0d0d-0000-4000-8000-00000000000d';
// Invented labels; the adder's name must never reach an owner.
const ADDER_LABEL = 'Adder Person Label';
const WRITER_REASON = 'Keeps the shared runbooks current for everyone.';

const capable = (id: string, slug: string) => ({ id, slug, name: `Source ${slug}`, description: '', inProcess: slug === 'board' });
const BOARD = capable(BOARD_ID, 'board');
const SOURCE = capable(SOURCE_ID, 'notes');
const HIDDEN = capable(HIDDEN_ID, 'hidden');

const SESSION = (role: string, principalId: string, extra: Record<string, unknown> = {}) => ({
  authMethod: 'session', scopes: ['projects:read', 'projects:write'], userId: `u-${role}`, sessionRole: role,
  principal: { id: principalId, handle: `u-${role}`, role },
  ...extra,
});
const ADMIN = SESSION('admin', ACCOUNT_ADMIN);
const OPERATOR = SESSION('operator', ACCOUNT_ADMIN);
const OWNER = SESSION('user', ACCOUNT_OWNER);
const READER = SESSION('user', ACCOUNT_READER);
const ROOT_SESSION = SESSION('admin', ACCOUNT_ADMIN, { scopes: ['root'] });
const ROOT_BEARER = { ...ROOT_SESSION, authMethod: 'principal_api_key', sessionRole: null };
const ACCOUNT_BEARER = { ...OWNER, authMethod: 'principal_api_key', sessionRole: null };
const API_KEY = { authMethod: 'api_key', scopes: ['root'], userId: 'api-key', principal: undefined };
const CONNECTOR = '0e0e0e0e-0000-4000-8000-00000000000e';
/** An rh_ bearer of a Connector under `accountId`, with its verified chain: what the MCP ingress presents. */
const bearerOf = (accountId: string) => ({
  authMethod: 'principal_api_key', scopes: ['services:read', 'projects:read', 'projects:write'], userId: 'connector', sessionRole: null,
  principal: { id: CONNECTOR, handle: 'connector', kind: 'service', status: 'active', parentPrincipalId: accountId, role: null },
  delegationLinks: [
    { principalId: CONNECTOR, kind: 'service', parentPrincipalId: accountId },
    { principalId: accountId, kind: 'human', parentPrincipalId: null },
  ],
});
const ACCOUNT_ROLES: Record<string, string> = { [ACCOUNT_ADMIN]: 'admin', [ACCOUNT_OWNER]: 'user', [ACCOUNT_READER]: 'user' };

const PROJECTS = [
  { id: P_OWNED, name: 'Owned project', status: 'active' },
  { id: P_OTHER, name: 'Other project', status: 'active' },
];
const GRANTS = [
  { project_id: P_OWNED, subject_type: 'user', subject_id: ACCOUNT_READER, operation: 'read', approval_id: APPROVAL_APPLIED,
    added_by: ACCOUNT_ADMIN, added_at: new Date('2026-10-20T10:00:00Z'), expires_at: new Date('2026-12-20T10:00:00Z') },
  { project_id: P_OWNED, subject_type: 'group', subject_id: GROUP_RELEVANT, operation: 'read', approval_id: null,
    added_by: 'system', added_at: new Date('2026-10-01T10:00:00Z'), expires_at: null },
  { project_id: P_OTHER, subject_type: 'user', subject_id: ACCOUNT_OUTSIDE, operation: 'write', approval_id: APPROVAL_STALLED,
    added_by: ACCOUNT_ADMIN, added_at: new Date('2026-10-21T10:00:00Z'), expires_at: new Date('2026-12-21T10:00:00Z') },
];
const PRINCIPALS = [
  { id: ACCOUNT_ADMIN, handle: 'adder', display_name: ADDER_LABEL, kind: 'human', status: 'active' },
  { id: ACCOUNT_READER, handle: 'reader', display_name: 'Reader Label', kind: 'human', status: 'active' },
  { id: ACCOUNT_OUTSIDE, handle: 'outside', display_name: 'Outside Label', kind: 'human', status: 'active' },
];
const WRITERS = [{
  accountId: ACCOUNT_READER, label: 'Reader Label', active: true, addedBy: { id: ACCOUNT_ADMIN, label: ADDER_LABEL },
  addedAt: '2026-10-19T10:00:00.000Z', reason: WRITER_REASON, expiresAt: null, approvalId: null, origin: 'direct',
}];

let auth: Record<string, unknown> = ADMIN;
let server: http.Server;
let baseUrl: string;
let owned: string[] = [];

function config(input: Partial<LifecycleExportConfig>): LifecycleExportConfig {
  return {
    enabled: true, sourceId: SOURCE_ID, sourceConfigVersion: 'v1', expectedServiceRevision: 'r1', issuer: 'core', actorRef: 'core',
    accountIds: [ACCOUNT_READER], projectIds: [P_OWNED, P_OTHER], projectGrants: [], personalConsents: [],
    keyRef: 'file:/nonexistent', kid: 'k', outputPath: '/nonexistent/a', generationPath: '/nonexistent/b', ...input,
  } as LifecycleExportConfig;
}

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, auth); next(); });
  app.use('/knowledge-source-access', knowledgeSourceAccessRouter);
  app.use('/knowledge-source-status', knowledgeSourceStatusRouter);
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
  auth = ADMIN;
  owned = [P_OWNED];
  recordLifecycleSelection(config({}));
  query.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (/FROM services/.test(sql)) {
      const found = [SOURCE, HIDDEN].find((s) => s.id === params[0]);
      return { rows: found ? [{ id: found.id, slug: found.slug, name: found.name, knowledge_relevant_groups: [GROUP_RELEVANT] }] : [] };
    }
    if (/FROM projects ORDER BY id/.test(sql)) return { rows: PROJECTS.map((p) => ({ id: p.id })) };
    if (/FROM projects WHERE id::text = ANY/.test(sql)) return { rows: PROJECTS.filter((p) => (params[0] as string[]).includes(p.id)) };
    if (/FROM projects ORDER BY name/.test(sql)) return { rows: PROJECTS };
    if (/FROM knowledge_compartment_grants/.test(sql)) {
      return { rows: params.length > 2 ? GRANTS.filter((g) => (params[2] as string[]).includes(g.project_id)) : GRANTS };
    }
    if (/FROM principals/.test(sql)) return { rows: PRINCIPALS.filter((p) => (params[0] as string[]).includes(p.id)) };
    if (/FROM groups/.test(sql)) return { rows: (params[0] as string[]).includes(GROUP_RELEVANT) ? [{ id: GROUP_RELEVANT, name: 'Relevant group' }] : [] };
    if (/FROM approvals/.test(sql)) {
      return { rows: [
        { id: APPROVAL_APPLIED, applied_effect: { sourceId: SOURCE_ID, generation: 7 } },
        { id: APPROVAL_STALLED, applied_effect: { sourceId: SOURCE_ID, export: 'stalled' } },
      ].filter((a) => (params[0] as string[]).includes(a.id)) };
    }
    if (/FROM knowledge_personal_consents/.test(sql)) return { rows: [{ count: 3 }] };
    if (/FROM (?:object_role_grants|grants|projects pr)/.test(sql)) return { rows: [] };
    throw new Error(`unexpected query: ${sql}`);
  });
  jest.spyOn(knowledgeSourceService, 'listKnowledgeCapableSources').mockResolvedValue([BOARD, SOURCE, HIDDEN] as never);
  listQueryable.mockResolvedValue([BOARD, SOURCE]);
  jest.spyOn(authorizationRepository, 'authorizePoint').mockImplementation((async (_actor: unknown, _type: string, id: string) =>
    ({ exists: true, allowed: true, concealed: false, resourceId: id })) as never);
  jest.spyOn(changeRequestService, 'ownedProjectIds').mockImplementation((async () => [...owned]) as never);
  jest.spyOn(knowledgeSharedWriterService, 'list').mockResolvedValue({ writers: WRITERS, youCanWrite: false } as never);
  jest.spyOn(principalService, 'getPrincipalById').mockImplementation((async (id: string) => (ACCOUNT_ROLES[id]
    ? { id, handle: `h-${id.slice(0, 4)}`, kind: 'human', status: 'active', role: ACCOUNT_ROLES[id], parentPrincipalId: null }
    : undefined)) as never);
});

function get(path: string): Promise<{ status: number; text: string; body: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}${path}`, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let body: unknown = null;
        try { body = JSON.parse(text); } catch { body = null; }
        resolve({ status: res.statusCode ?? 0, text, body, headers: res.headers });
      });
    }).on('error', reject);
  });
}

const grantSql = () => query.mock.calls.filter(([sql]) => /FROM knowledge_compartment_grants/.test(String(sql)));

describe('(P) every plane applies C4 identically (owner ruling E537)', () => {
  // The dashboard reads with the session cookie; the `relayhall` CLI reads with the
  // login JWT `relayhall login` caches (a login-session kind) or an rh_ token;
  // REST is the route itself; MCP presents the caller's rh_ bearer.
  const asCli = (who: Record<string, unknown>) => ({ ...who, authMethod: 'dashboard_jwt', sessionRole: null });
  /** The same Account in a session WITHOUT the administrator arm: what a bearer of it may at most read. */
  const withoutAdministratorArm = (who: any) => ({ ...who, scopes: ['services:read', 'projects:read', 'projects:write'], sessionRole: 'user',
    principal: { ...who.principal, role: 'user' } });
  const ids = [SOURCE_ID, HIDDEN_ID, UNKNOWN_ID, BOARD_ID, 'not-a-uuid'];

  it.each([
    ['an administrator', ADMIN, ACCOUNT_ADMIN, [P_OWNED], true],
    ['an operator', OPERATOR, ACCOUNT_ADMIN, [P_OWNED], true],
    ['a root session', ROOT_SESSION, ACCOUNT_ADMIN, [P_OWNED], true],
    ['a Project owner', OWNER, ACCOUNT_OWNER, [P_OWNED], false],
    ['a person with no standing', READER, ACCOUNT_READER, [], false],
  ])('answers %s alike on the dashboard, through the CLI and over the MCP bearer, allowed and concealed', async (_label, who, account, own, administrator) => {
    for (const id of ids) {
      owned = own as string[];
      auth = who;
      const dashboard = await get(`/knowledge-source-access/${id}`);
      auth = asCli(who);
      const cli = await get(`/knowledge-source-access/${id}`);
      auth = bearerOf(account as string);
      const mcp = await get(`/knowledge-source-access/${id}`);
      auth = withoutAdministratorArm(who);
      const ownerView = await get(`/knowledge-source-access/${id}`);
      expect({ id, status: cli.status, text: cli.text }).toEqual({ id, status: dashboard.status, text: dashboard.text });
      const bearerExpected = administrator ? ownerView : dashboard;
      expect({ id, status: mcp.status, text: mcp.text }).toEqual({ id, status: bearerExpected.status, text: bearerExpected.text });
      if (administrator && mcp.status === 200) {
        expect(dashboard.body.viewer).toBe('administrator');
        expect(mcp.body.viewer).not.toBe('administrator');
      }
    }
  });

  it('the MCP tool composes exactly this route; a bearer with no resolvable Account and the API key are refused before any read', async () => {
    for (const [who, code] of [[ACCOUNT_BEARER, 'PRINCIPAL_REQUIRED'], [ROOT_BEARER, 'PRINCIPAL_REQUIRED'], [API_KEY, 'KNOWLEDGE_SOURCE_ACCESS_REQUIRES_SESSION']] as const) {
      auth = who;
      const answer = await get(`/knowledge-source-access/${SOURCE_ID}`);
      expect(answer.body.code).toBe(code);
    }
    expect(grantSql()).toHaveLength(0);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { MCP_TOOLS } = require('../mcp/registry');
    expect(MCP_TOOLS.filter((tool: { name: string }) => tool.name === 'relayhall_knowledge_access_get')).toHaveLength(1);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const registry: string = require('fs').readFileSync(require('path').join(__dirname, '..', 'mcp', 'registry.ts'), 'utf8');
    expect(registry.match(/path:\s*`\/knowledge-source-access\//g)).toHaveLength(1);
  });
});

