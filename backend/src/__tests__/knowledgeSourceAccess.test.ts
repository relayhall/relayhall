/**
 * F14 Knowledge pages, slice F14-3b (design ratified as E497, section 3.2,
 * choice C4 - a NEW READ AUTHORITY): the Access tab read
 * `GET /knowledge-source-access/:id`, over the PRODUCTION router with no
 * database.
 *
 *   (G) a login-session read: every bearer (a root bearer, an Account bearer,
 *       the API key) is refused by the act's own code before anything is read;
 *       a session with no resolved principal is refused;
 *   (N) the board source, a source outside the viewer's set, an unknown id and a
 *       non-UUID id answer the byte-identical 404, the same body the status
 *       read answers;
 *   (V) the VIEWER is decided by the server: root and an administrator session
 *       read every row; any other session is an owner exactly when the
 *       change-request owner tier (`ChangeRequestService.ownedProjectIds`)
 *       reaches a Project, and otherwise gets 200 with empty rows, never 403;
 *       no request parameter chooses;
 *   (F) what an owner never receives: another Project, the consent count, the
 *       account selection, a subject id, a delivery reason, an approval's
 *       export state, the name of the person who added a row, or a writer row's
 *       administration fields;
 *   (D) "delivered" is the lifecycle exporter's own filter, reason by reason;
 *   (X) the export selection is shown as of the last signed snapshot: stale
 *       after sixty seconds, no live export without one.
 *
 * The real-PostgreSQL half (the owner tier over stored ownership rows, Group
 * stewards, a write grant that confers nothing) is knowledgeSourceAccessLive.test.ts.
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
import { delegationService } from '../services/DelegationService';
import { recordLifecycleSelection, type LifecycleExportConfig } from '../services/KnowledgeLifecycleExporter';
import { knowledgeSourceAccessRouter, knowledgeSourceStatusRouter } from '../routes/knowledgeSourcePages';
import { ACCESS_STALE_AFTER_SECONDS, deliveryOf, readSourceAccess } from '../services/KnowledgeSourceAccess';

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
const ACCOUNT_ROLES: Record<string, string> = { [ACCOUNT_ADMIN]: 'admin', [ACCOUNT_OWNER]: 'user', [ACCOUNT_READER]: 'user', [ACCOUNT_OUTSIDE]: 'admin' };
/**
 * An rh_ bearer of a Connector under `accountId`, with its verified chain (E548:
 * it reads as its Account) and its Account's role on the chain as the ingress
 * resolves it. `main` appoints it the Account's Main in the fixture store
 * (owner ruling E612: an administrator's Main is an administrator bearer).
 */
const bearerOf = (accountId: string, scopes: string[] = ['services:read', 'projects:read', 'projects:write'], main = false) => ({
  authMethod: 'principal_api_key', scopes, userId: 'connector', sessionRole: null, main,
  principal: { id: CONNECTOR, handle: 'connector', kind: 'service', status: 'active', parentPrincipalId: accountId, role: null },
  delegationLinks: [
    { principalId: CONNECTOR, kind: 'service', parentPrincipalId: accountId, role: null },
    { principalId: accountId, kind: 'human', parentPrincipalId: null, role: ACCOUNT_ROLES[accountId] ?? 'user' },
  ],
});
/** An administrator's Account that is disabled: its bearers read nothing. */
const DISABLED_ACCOUNTS = new Set([ACCOUNT_OUTSIDE]);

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
/** Sources the caller's own authority cannot read at the point (what GET /services/{id} conceals). */
let unreadable = new Set<string>();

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
  // The store's chain for a Connector bearer: what the administrator-bearer rule re-reads (E612).
  jest.spyOn(delegationService, 'resolveChain').mockImplementation((async (principalId: string) => {
    const who = auth as { main?: boolean; principal?: { parentPrincipalId?: string | null } };
    const account = String(who.principal?.parentPrincipalId ?? '');
    const link = (id: string, kind: string, parent: string | null, extra: Record<string, unknown> = {}) => ({
      principalId: id, kind, role: kind === 'human' ? (ACCOUNT_ROLES[id] ?? 'user') : null,
      status: DISABLED_ACCOUNTS.has(id) ? 'disabled' : 'active', parentPrincipalId: parent, boundTaskId: null,
      legacyIdentity: false, ownExpression: null, liveCredentialCount: 1, ownerControlAccountId: null, ...extra,
    });
    return { alive: true, deadReason: null, links: [
      link(principalId, 'service', account, { ownerControlAccountId: who.main ? account : null }), link(account, 'human', null)] };
  }) as never);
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
  unreadable = new Set();
  jest.spyOn(authorizationRepository, 'authorizePoint').mockImplementation((async (_actor: unknown, _type: string, id: string) =>
    (unreadable.has(id) ? { exists: true, allowed: false, concealed: true } : { exists: true, allowed: true, concealed: false, resourceId: id })) as never);
  jest.spyOn(changeRequestService, 'ownedProjectIds').mockImplementation((async () => [...owned]) as never);
  jest.spyOn(knowledgeSharedWriterService, 'list').mockResolvedValue({ writers: WRITERS, youCanWrite: false } as never);
  jest.spyOn(principalService, 'getPrincipalById').mockImplementation((async (id: string) => (ACCOUNT_ROLES[id]
    ? { id, handle: `h-${id.slice(0, 4)}`, kind: 'human', status: DISABLED_ACCOUNTS.has(id) ? 'disabled' : 'active', role: ACCOUNT_ROLES[id], parentPrincipalId: null }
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

describe('(G) the Access read is a login-session or rh_ bearer read', () => {
  it('refuses the legacy API key with the act code and reads nothing', async () => {
    auth = API_KEY;
    const answer = await get(`/knowledge-source-access/${SOURCE_ID}`);
    expect({ status: answer.status, code: answer.body?.code }).toEqual({ status: 403, code: 'KNOWLEDGE_SOURCE_ACCESS_REQUIRES_SESSION' });
    expect(query).not.toHaveBeenCalled();
    expect(listQueryable).not.toHaveBeenCalled();
    expect(knowledgeSourceService.listKnowledgeCapableSources).not.toHaveBeenCalled();
  });

  it('refuses an rh_ bearer whose Account chain does not resolve, and reads nothing', async () => {
    for (const who of [ROOT_BEARER, ACCOUNT_BEARER, bearerOf('99999999-0000-4000-8000-000000000099')]) {
      auth = who;
      const answer = await get(`/knowledge-source-access/${SOURCE_ID}`);
      expect({ status: answer.status, code: answer.body?.code }).toEqual({ status: 403, code: 'PRINCIPAL_REQUIRED' });
    }
    expect(query).not.toHaveBeenCalled();
    expect(listQueryable).not.toHaveBeenCalled();
  });

  it("refuses an rh_ bearer whose Account is not active, even an administrator's", async () => {
    auth = bearerOf(ACCOUNT_OUTSIDE);
    const answer = await get(`/knowledge-source-access/${SOURCE_ID}`);
    expect({ status: answer.status, code: answer.body?.code }).toEqual({ status: 403, code: 'PRINCIPAL_REQUIRED' });
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses a login session with no resolved principal', async () => {
    for (const who of [{ ...ADMIN, principal: undefined }, { ...OWNER, principal: undefined }]) {
      auth = who;
      const answer = await get(`/knowledge-source-access/${SOURCE_ID}`);
      expect({ status: answer.status, code: answer.body?.code }).toEqual({ status: 403, code: 'PRINCIPAL_REQUIRED' });
    }
    expect(query).not.toHaveBeenCalled();
  });
});

describe('(N) a source the viewer may not address answers one 404', () => {
  it('answers the byte-identical body for the board source, a hidden, an unknown and a malformed id (owner arm), the same as the status read', async () => {
    auth = OWNER;
    const answers = await Promise.all([BOARD_ID, HIDDEN_ID, UNKNOWN_ID, 'not-a-uuid'].map((id) => get(`/knowledge-source-access/${id}`)));
    const status = await get(`/knowledge-source-status/${UNKNOWN_ID}`);
    for (const answer of answers) {
      expect(answer.status).toBe(404);
      expect(answer.text).toBe(status.text);
    }
    expect(answers[0].body.code).toBe('KNOWLEDGE_SOURCE_NOT_FOUND');
  });

  it('answers the same 404 for the board source, an unknown and a malformed id (administrator arm)', async () => {
    auth = ADMIN;
    const answers = await Promise.all([BOARD_ID, UNKNOWN_ID, 'not-a-uuid'].map((id) => get(`/knowledge-source-access/${id}`)));
    expect(new Set(answers.map((a) => `${a.status} ${a.text}`)).size).toBe(1);
    expect(answers[0].status).toBe(404);
    const hidden = await get(`/knowledge-source-access/${HIDDEN_ID}`);
    expect(hidden.status).toBe(200);
  });
});

describe('(V) the viewer is decided by the server', () => {
  it('reads every row for an administrator, an operator and a root session, and never caches the answer', async () => {
    for (const who of [ADMIN, OPERATOR, ROOT_SESSION]) {
      auth = who;
      const answer = await get(`/knowledge-source-access/${SOURCE_ID}`);
      expect(answer.status).toBe(200);
      expect(answer.headers['cache-control']).toBe('private, no-store');
      expect(answer.body.viewer).toBe('administrator');
      expect(answer.body.projects.map((p: any) => p.id).sort()).toEqual([P_OWNED, P_OTHER].sort());
      expect(answer.body.personalConsents).toEqual({ count: 3 });
    }
    expect(changeRequestService.ownedProjectIds).not.toHaveBeenCalled();
  });

  it('reads the owner view for a session the change-request owner tier admits, from ownedProjectIds over its own predicate', async () => {
    auth = OWNER;
    const answer = await get(`/knowledge-source-access/${SOURCE_ID}`);
    expect(answer.status).toBe(200);
    expect(answer.body.viewer).toBe('owner');
    expect(changeRequestService.ownedProjectIds).toHaveBeenCalledTimes(1);
    const call = (changeRequestService.ownedProjectIds as jest.Mock).mock.calls[0];
    expect(call).toHaveLength(1);
    expect(call[0]).toMatchObject({ principalId: ACCOUNT_OWNER });
  });

  it('answers 200 with empty rows, never 403, to a session that owns no Project, and reads no grant row', async () => {
    auth = READER;
    owned = [];
    const answer = await get(`/knowledge-source-access/${SOURCE_ID}`);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      success: true, schemaVersion: 'rh.knowledge-source.access/1', sourceId: SOURCE_ID, viewer: 'none',
      export: null, projects: [], truncated: false, sharedWriters: { scope: 'organisation', writers: [] },
    });
    expect(grantSql()).toHaveLength(0);
    expect(knowledgeSharedWriterService.list).not.toHaveBeenCalled();
  });

  it("gives an administrator bearer (her Main, owner ruling E612) the administrator view, exactly as her session reads it", async () => {
    auth = ADMIN;
    const session = await get(`/knowledge-source-access/${SOURCE_ID}`);
    auth = bearerOf(ACCOUNT_ADMIN, ['services:read'], true);
    const main = await get(`/knowledge-source-access/${SOURCE_ID}`);
    expect(main.body.viewer).toBe('administrator');
    expect(main.text).toBe(session.text);
    expect(changeRequestService.ownedProjectIds).not.toHaveBeenCalled();
  });

  it("never gives an rh_ bearer that is not an administrator bearer the administrator view, not even an administrator's other Connector: at most the owner view", async () => {
    auth = bearerOf(ACCOUNT_ADMIN);
    const administrator = await get(`/knowledge-source-access/${SOURCE_ID}`);
    expect(administrator.body.viewer).toBe('owner');
    expect(administrator.text).not.toContain('personalConsents');
    expect(administrator.text).not.toContain(P_OTHER);
    auth = bearerOf(ACCOUNT_OWNER, ['root']);
    const owner = await get(`/knowledge-source-access/${SOURCE_ID}`);
    expect(owner.body.viewer).toBe('owner');
    expect(owner.body.projects.map((p: any) => p.id)).toEqual([P_OWNED]);
    expect(knowledgeSharedWriterService.list).toHaveBeenLastCalledWith(expect.anything(), ACCOUNT_OWNER, expect.anything());
  });

  it('lets no request parameter choose the viewer', async () => {
    auth = READER;
    owned = [];
    const answer = await get(`/knowledge-source-access/${SOURCE_ID}?viewer=administrator&audience=estate&accountId=${ACCOUNT_ADMIN}`);
    expect(answer.body.viewer).toBe('none');
    auth = OWNER;
    owned = [P_OWNED];
    const owner = await get(`/knowledge-source-access/${SOURCE_ID}?viewer=administrator`);
    expect(owner.body.viewer).toBe('owner');
    expect(owner.body.projects.map((p: any) => p.id)).toEqual([P_OWNED]);
  });

  it("reads every source through the caller's own point authority first: a source it cannot GET is the same 404, for an administrator too", async () => {
    unreadable = new Set([SOURCE_ID]);
    const unknown = await get(`/knowledge-source-access/${UNKNOWN_ID}`);
    for (const who of [OWNER, ADMIN, bearerOf(ACCOUNT_OWNER)]) {
      auth = who;
      const refused = await get(`/knowledge-source-access/${SOURCE_ID}`);
      expect({ status: refused.status, text: refused.text }).toEqual({ status: 404, text: unknown.text });
    }
    expect(authorizationRepository.authorizePoint).toHaveBeenCalledWith(expect.anything(), 'service', SOURCE_ID, 'read');
    expect(grantSql()).toHaveLength(0);
  });
});

describe('(F) what an owner never receives', () => {
  it("lists only the owner's Projects and asks the grant table for those Projects only", async () => {
    auth = OWNER;
    const answer = await get(`/knowledge-source-access/${SOURCE_ID}`);
    expect(answer.body.projects).toEqual([{
      id: P_OWNED, name: 'Owned project', active: true, exported: true,
      grants: [
        { subject: { type: 'account', label: 'Reader Label' }, operation: 'read', addedBy: 'person',
          expiresAt: '2026-12-20T10:00:00.000Z', approvalId: APPROVAL_APPLIED },
        { subject: { type: 'group', label: 'Relevant group' }, operation: 'read', addedBy: 'system', expiresAt: null, approvalId: null },
      ],
    }]);
    expect(grantSql()).toHaveLength(1);
    expect(grantSql()[0][1][2]).toEqual([P_OWNED]);
  });

  it('carries no consent count, account selection, subject id, delivery reason, approval state or adder name', async () => {
    auth = OWNER;
    const answer = await get(`/knowledge-source-access/${SOURCE_ID}`);
    expect(Object.keys(answer.body).sort()).toEqual(['export', 'projects', 'schemaVersion', 'sharedWriters', 'sourceId', 'success', 'truncated', 'viewer']);
    expect(Object.keys(answer.body.export).sort()).toEqual(['live', 'projectSelection', 'recordedAt', 'stale', 'staleAfterSeconds']);
    for (const forbidden of [ADDER_LABEL, ACCOUNT_ADMIN, ACCOUNT_OUTSIDE, GROUP_RELEVANT, P_OTHER, 'Outside Label',
      'notDeliveredReason', 'delivered', 'personalConsents', 'accountSelection', 'stalled', 'generation', 'addedAt']) {
      expect(answer.text).not.toContain(forbidden);
    }
    expect(answer.text).not.toContain(`"id":"${ACCOUNT_READER}"`);
  });

  it('shows the shared writers as accountId and label only', async () => {
    auth = OWNER;
    const answer = await get(`/knowledge-source-access/${SOURCE_ID}`);
    expect(answer.body.sharedWriters).toEqual({ scope: 'organisation', writers: [{ accountId: ACCOUNT_READER, label: 'Reader Label' }] });
    expect(answer.text).not.toContain(WRITER_REASON);
  });
});

describe('(D) delivered is the lifecycle exporter filter', () => {
  const selection = recordLifecycleSelection(config({ sourceId: '55555555-0000-4000-8000-000000000055' }));
  const human = { kind: 'human', status: 'active' };
  const project = { id: P_OWNED, status: 'active' };
  const relevant = new Set([GROUP_RELEVANT]);
  it.each([
    ['no live export', { selection: null }, 'no-live-export'],
    ['a Project outside the selection', { project: { id: '99999999-0000-4000-8000-000000000099', status: 'active' } }, 'project-not-exported'],
    ['a write grant on an inactive Project', { project: { id: P_OWNED, status: 'archived' }, operation: 'write' }, 'project-inactive'],
    ['an Account outside the selection', { subject: { type: 'user', id: ACCOUNT_OUTSIDE }, account: human }, 'subject-not-exported'],
    ['an Account that no longer exists', { account: null }, 'subject-not-exported'],
    ['a service identity', { account: { kind: 'service', status: 'active' } }, 'subject-not-human'],
    ['a disabled Account', { account: { kind: 'human', status: 'disabled' } }, 'subject-inactive'],
    ['a Group the source does not declare', { subject: { type: 'group', id: ACCOUNT_OUTSIDE }, account: null, groupExists: true }, 'group-not-relevant'],
    ['a relevant Group that no longer exists', { subject: { type: 'group', id: GROUP_RELEVANT }, account: null, groupExists: false }, 'group-not-relevant'],
  ])('names the first failing condition of the exporter filter: %s', (_label, change, reason) => {
    const input = {
      selection, project, subject: { type: 'user' as const, id: ACCOUNT_READER }, account: human, groupExists: false, relevantGroups: relevant,
      ...(change as Record<string, unknown>),
    };
    expect(deliveryOf(input as never)).toEqual({ delivered: false, reason });
  });

  it('delivers an exported active human Account and a relevant Group, and every human Account in all-human mode', () => {
    const base = { selection, project, account: human, groupExists: true, relevantGroups: relevant };
    expect(deliveryOf({ ...base, subject: { type: 'user', id: ACCOUNT_READER } })).toEqual({ delivered: true, reason: null });
    expect(deliveryOf({ ...base, subject: { type: 'group', id: GROUP_RELEVANT } })).toEqual({ delivered: true, reason: null });
    const allHuman = recordLifecycleSelection(config({ sourceId: '66666666-0000-4000-8000-000000000066', accountSelection: 'all-human', accountIds: [] }));
    expect(deliveryOf({ ...base, selection: allHuman, subject: { type: 'user', id: ACCOUNT_OUTSIDE } })).toEqual({ delivered: true, reason: null });
    expect(deliveryOf({ ...base, project: { id: P_OWNED, status: 'archived' }, operation: 'read', subject: { type: 'user', id: ACCOUNT_READER } })).toEqual({ delivered: true, reason: null });
    expect(deliveryOf({ ...base, project: { id: P_OWNED, status: 'archived' }, operation: 'write', subject: { type: 'user', id: ACCOUNT_READER } })).toEqual({ delivered: false, reason: 'project-inactive' });
  });

  it('marks each administrator row delivered or not, with the reason, the adder and the approval export state', async () => {
    auth = ADMIN;
    const answer = await get(`/knowledge-source-access/${SOURCE_ID}`);
    const rows = Object.fromEntries(answer.body.projects.map((p: any) => [p.id, p.grants]));
    expect(rows[P_OWNED][0]).toEqual({
      subject: { type: 'account', id: ACCOUNT_READER, label: 'Reader Label' }, operation: 'read',
      addedBy: { kind: 'person', id: ACCOUNT_ADMIN, label: ADDER_LABEL }, addedAt: '2026-10-20T10:00:00.000Z',
      expiresAt: '2026-12-20T10:00:00.000Z', approval: { id: APPROVAL_APPLIED, export: 'applied', generation: 7 },
      delivered: true, notDeliveredReason: null,
    });
    expect(rows[P_OWNED][1]).toMatchObject({ subject: { type: 'group', id: GROUP_RELEVANT }, addedBy: { kind: 'system' }, approval: null, delivered: true });
    expect(rows[P_OTHER][0]).toMatchObject({
      subject: { id: ACCOUNT_OUTSIDE }, operation: 'write', approval: { id: APPROVAL_STALLED, export: 'stalled', generation: null },
      delivered: false, notDeliveredReason: 'subject-not-exported',
    });
    expect(answer.body.export.accountSelection).toEqual({ mode: 'explicit', count: 1 });
    expect(answer.body.sharedWriters.writers).toEqual(WRITERS);
  });
});

describe('(X) the export selection is as of the last signed snapshot', () => {
  it('marks the selection stale after sixty seconds', async () => {
    const recordedAt = new Date('2026-10-26T10:00:00Z');
    recordLifecycleSelection(config({}), recordedAt);
    const fresh = await readSourceAccess({ id: SOURCE_ID, slug: 'notes', name: 'Notes', relevantGroups: [] }, { kind: 'administrator' }, ACCOUNT_ADMIN,
      new Date(recordedAt.getTime() + ACCESS_STALE_AFTER_SECONDS * 1000));
    const stale = await readSourceAccess({ id: SOURCE_ID, slug: 'notes', name: 'Notes', relevantGroups: [] }, { kind: 'administrator' }, ACCOUNT_ADMIN,
      new Date(recordedAt.getTime() + ACCESS_STALE_AFTER_SECONDS * 1000 + 1000));
    expect((fresh.export as any)).toMatchObject({ live: true, stale: false, recordedAt: recordedAt.toISOString(), staleAfterSeconds: 60 });
    expect((stale.export as any).stale).toBe(true);
  });

  it('says there is no live export without a snapshot, and then marks every Project not exported', async () => {
    auth = ADMIN;
    const answer = await get(`/knowledge-source-access/${HIDDEN_ID}`);
    expect(answer.body.export).toEqual({ live: false, recordedAt: null, stale: false, staleAfterSeconds: 60, projectSelection: null, accountSelection: null });
    expect(answer.body.projects.every((p: any) => p.exported === false)).toBe(true);
  });

  it('lists every Project as exported in all-projects mode', async () => {
    recordLifecycleSelection(config({ projectSelection: 'all-projects', projectIds: [] }));
    auth = ADMIN;
    const answer = await get(`/knowledge-source-access/${SOURCE_ID}`);
    expect(answer.body.export.projectSelection).toBe('all-projects');
    expect(answer.body.projects.map((p: any) => [p.id, p.exported])).toEqual([[P_OWNED, true], [P_OTHER, true]]);
  });
});
