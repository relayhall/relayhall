/**
 * F14 Knowledge pages, slice F14-3a (design ratified as E497): the two core
 * reads behind the Sources tab, over the PRODUCTION routers with no database.
 *
 *   (G) the gate of the administration list: every bearer (a root bearer, an
 *       Account bearer, the API key) and every non-administrator session is
 *       refused, by the act's own code; root and an administrator session pass;
 *   (B) no secret value anywhere in the body: the channel bearer is SEEDED into
 *       the environment and the whole response is scanned for it;
 *   (O) the registration origin of each source: through Services, by hand,
 *       built in;
 *   (S) the status gate and its two audiences: the API key refused, a bearer
 *       whose chain does not resolve refused (a resolved bearer reads its own
 *       principal's rows: knowledgeSourcePagesPlanes.test.ts); root and an
 *       administrator session read the estate; any other session reads its OWN
 *       rows (the SQL carries the session's principal, the estate SQL does not):
 *       a parentless Account's together with its own Connectors and Agents, the
 *       subtree walked from the stored principal chain by the ONE helper the
 *       recorded figures use (owner ruling E574), and a session that resolved to
 *       a parented principal only that principal's rows; no request parameter
 *       chooses the arm;
 *   (N) a source outside the viewer's set, an unknown id and a non-UUID id answer
 *       the byte-identical 404;
 *   (A) aggregates only: no row field other than the class, a count and a time
 *       leaves the endpoint, and the SQL itself selects nothing else;
 *   (C) the outcome classes of design section 3.1.
 *
 * The real-PostgreSQL half (a second Account's searches never change another
 * Account's figures; the aggregates over stored rows) is
 * knowledgeSourcePagesLive.test.ts.
 */
import express from 'express';
import http from 'http';

jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
jest.mock('../routes/knowledge', () => ({ listQueryableSources: jest.fn() }));

import { pool } from '../db/connection';
import { listQueryableSources } from '../routes/knowledge';
import { knowledgeSourceService } from '../services/KnowledgeSourceService';
import { serviceRegistry } from '../services/ServiceRegistry';
import {
  knowledgeSourceAdministrationRouter, knowledgeSourceStatusRouter,
} from '../routes/knowledgeSourcePages';
import { getStatusSql, searchStatusSql } from '../services/KnowledgeSourceStatus';
import { accountSubtreeSql } from '../services/KnowledgeOwnAudience';
import { sourceSearchSql } from '../services/KnowledgeStatistics';

const query = pool.query as jest.Mock;
const listQueryable = listQueryableSources as jest.Mock;

// Built, not written out: a fixture that looks like a credential would be a publication-gate finding.
const SECRET = ['seeded', 'channel', 'bearer', 'value'].join('-');
const DELIVERY_VALUE = ['seeded', 'delivery', 'value', 'must', 'not', 'leak'].join('-');
const BOARD_ID = '00000000-0000-4000-8000-0000000000b0';
const HAND_ID = '11111111-0000-4000-8000-0000000000a1';
const REGISTERED_ID = '22222222-0000-4000-8000-0000000000a2';
const HIDDEN_ID = '33333333-0000-4000-8000-0000000000a3';
const ACCOUNT_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ACCOUNT_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const FINGERPRINT = 'ab'.repeat(32);

const summary = (id: string, slug: string, extra: Record<string, unknown> = {}) => ({
  id, slug, name: `Source ${slug}`, description: `About ${slug}`, inProcess: slug === 'board',
  claimsMode: 'asserted', subjectMode: 'pairwise',
  classes: [{ key: 'notes', content: 'docs' }], compartments: [],
  protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['note'], ...extra,
});
const BOARD = summary(BOARD_ID, 'board', { protocol_version: undefined, compartment_mode: undefined, categories: undefined, compartments: ['reports'] });
const HAND = summary(HAND_ID, 'hand-made');
const REGISTERED = summary(REGISTERED_ID, 'registered');
const HIDDEN = summary(HIDDEN_ID, 'hidden');

const serviceRecord = (id: string, slug: string) => ({
  id, slug, name: `Source ${slug}`, status: 'published', currentDescriptorVersion: 1,
  knowledgeQueryEndpoint: `https://${slug}.example.org/knowledge/search`,
  knowledgeGetEndpoint: `https://${slug}.example.org/knowledge/get`,
  knowledgeWriteEndpoint: null,
  knowledgeCoreCredentialRef: `knowledge-source/${slug}`,
  knowledgeClaimsMode: 'asserted', knowledgeSubjectMode: 'pairwise',
  knowledgeRelevantGroups: [], knowledgeAllowedNetworks: [],
  deliveryHasSecret: true, deliverySecret: DELIVERY_VALUE,
});

const SESSION = (role: string, principalId: string, extra: Record<string, unknown> = {}) => ({
  authMethod: 'session', scopes: [], userId: `u-${role}`, sessionRole: role,
  principal: { id: principalId, handle: `u-${role}`, role },
  ...extra,
});
const ADMIN = SESSION('admin', ACCOUNT_A);
const EDITOR = SESSION('editor', ACCOUNT_B);
/** The same editor as the authentication really resolves a person: a parentless human Account. */
const EDITOR_ACCOUNT = { ...EDITOR, principal: { ...EDITOR.principal, kind: 'human', parentPrincipalId: null } };
const CONNECTOR_ID = '0e0e0e0e-0000-4000-8000-00000000000e';
/** A login session that resolved to a parentless principal that is not an Account (a Group). */
const GROUP_SESSION = SESSION('user', CONNECTOR_ID, {
  principal: { id: CONNECTOR_ID, handle: 'group:readers', role: 'user', kind: 'group', parentPrincipalId: null },
});
/** A login session that resolved to a parented principal: Account B's Connector. */
const CONNECTOR_SESSION = SESSION('user', CONNECTOR_ID, {
  principal: { id: CONNECTOR_ID, handle: 'u-connector', role: 'user', kind: 'service', parentPrincipalId: ACCOUNT_B },
});
const ROOT_SESSION = SESSION('admin', ACCOUNT_A, { scopes: ['root'] });
const ROOT_BEARER = { ...ROOT_SESSION, authMethod: 'principal_api_key', sessionRole: null };
const ACCOUNT_BEARER = { ...EDITOR, authMethod: 'principal_api_key', sessionRole: null, scopes: ['knowledge-contents:read'] };
const API_KEY = { authMethod: 'api_key', scopes: ['root'], userId: 'api-key', principal: undefined };

let auth: Record<string, unknown> = ADMIN;
let server: http.Server;
let baseUrl: string;
let searchRows: Array<Record<string, unknown>> = [];
let getRows: Array<Record<string, unknown>> = [];
let registrationRows: Array<Record<string, unknown>> = [];

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, auth); next(); });
  app.use('/knowledge-source-administration', knowledgeSourceAdministrationRouter);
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
  searchRows = [];
  getRows = [];
  registrationRows = [];
  process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({
    'knowledge-source/hand-made': { bearer: SECRET },
    'knowledge-source/registered': { bearer: `${SECRET}-two` },
  });
  query.mockImplementation(async (sql: string) => {
    // E543: the built-in default connector's facts; no Service has its slug here.
    if (/WHERE s\.slug = \$1/.test(sql)) return { rows: [] };
    if (/FROM knowledge_source_registrations/.test(sql)) return { rows: registrationRows };
    if (/FROM principals/.test(sql)) return { rows: [{ id: ACCOUNT_A, display_name: 'Ada Admin', handle: 'ada' }] };
    if (/FROM knowledge_search_audit/.test(sql)) return { rows: searchRows };
    if (/FROM knowledge_get_audit/.test(sql)) return { rows: getRows };
    throw new Error(`unexpected query: ${sql}`);
  });
  jest.spyOn(knowledgeSourceService, 'listKnowledgeCapableSources').mockResolvedValue([BOARD, HAND, REGISTERED, HIDDEN] as never);
  jest.spyOn(serviceRegistry, 'getByIdOrSlug').mockImplementation((async (idOrSlug: string) => {
    const found = [BOARD, HAND, REGISTERED, HIDDEN].find((s) => s.id === idOrSlug || s.slug === idOrSlug);
    return serviceRecord(found!.id, found!.slug);
  }) as never);
  listQueryable.mockResolvedValue([REGISTERED]);
});
afterEach(() => { delete process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS; });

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

const NOW = new Date();
const recent = (hours: number) => new Date(NOW.getTime() - hours * 3600_000);

describe('(G) the administration list is a root or administrator LOGIN-SESSION read', () => {
  it.each([
    ['a root bearer', ROOT_BEARER, 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_SESSION'],
    ['an Account bearer', ACCOUNT_BEARER, 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_SESSION'],
    ['the legacy API key', API_KEY, 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_SESSION'],
    ['an editor session', EDITOR, 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_ADMINISTRATOR'],
  ])('refuses %s with the act code and reads nothing', async (_label, who, code) => {
    auth = who;
    const answer = await get('/knowledge-source-administration');
    expect({ status: answer.status, code: answer.body?.code }).toEqual({ status: 403, code });
    expect(query).not.toHaveBeenCalled();
    expect(knowledgeSourceService.listKnowledgeCapableSources).not.toHaveBeenCalled();
  });

  it('refuses a login session with no resolved principal', async () => {
    auth = { ...ADMIN, principal: undefined };
    const answer = await get('/knowledge-source-administration');
    expect({ status: answer.status, code: answer.body?.code }).toEqual({ status: 403, code: 'PRINCIPAL_REQUIRED' });
  });

  it('admits an administrator session and a root session, and never caches the answer', async () => {
    for (const who of [ADMIN, ROOT_SESSION, SESSION('operator', ACCOUNT_A)]) {
      auth = who;
      const answer = await get('/knowledge-source-administration');
      expect(answer.status).toBe(200);
      expect(answer.headers['cache-control']).toBe('private, no-store');
      expect(answer.body.sources).toHaveLength(4);
    }
  });
});

describe('(B)(O) the list carries reference NAMES and booleans, never a secret, and says how each source was registered', () => {
  it('scans the whole body for the seeded channel bearer and the delivery secret', async () => {
    registrationRows = [{
      service_id: REGISTERED_ID, certificate_sha256: FINGERPRINT, fingerprint_confirmation: 'checked',
      confirmed_by: ACCOUNT_A, confirmed_at: recent(1), bundle_sha256: 'cd'.repeat(32), step_up_token_id: 'tok',
    }];
    const answer = await get('/knowledge-source-administration');
    expect(answer.status).toBe(200);
    expect(answer.text).not.toContain(SECRET);
    expect(answer.text).not.toContain(DELIVERY_VALUE);
    expect(answer.text).not.toMatch(/"bearer"/);
    const hand = answer.body.sources.find((s: any) => s.id === HAND_ID);
    expect(hand.ownerPlane).toMatchObject({
      credentialReference: 'knowledge-source/hand-made', credentialResolves: true,
      queryEndpoint: 'https://hand-made.example.org/knowledge/search',
    });
  });

  it('reports a reference that does not resolve as false, not as an error', async () => {
    delete process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS;
    const answer = await get('/knowledge-source-administration');
    const hand = answer.body.sources.find((s: any) => s.id === HAND_ID);
    expect(hand.ownerPlane.credentialResolves).toBe(false);
  });

  it('marks the origin: through Services, by hand, built in; the registration state only where a row exists', async () => {
    registrationRows = [{
      service_id: REGISTERED_ID, certificate_sha256: FINGERPRINT, fingerprint_confirmation: 'typed',
      confirmed_by: ACCOUNT_A, confirmed_at: recent(2), bundle_sha256: 'cd'.repeat(32), step_up_token_id: 'tok',
    }];
    const answer = await get('/knowledge-source-administration');
    const byId = Object.fromEntries(answer.body.sources.map((s: any) => [s.id, s]));
    expect(byId[BOARD_ID]).toMatchObject({ registrationOrigin: 'built-in', ownerPlane: null, registration: null });
    expect(byId[HAND_ID]).toMatchObject({ registrationOrigin: 'by-hand', registration: null });
    expect(byId[REGISTERED_ID].registrationOrigin).toBe('services');
    expect(byId[REGISTERED_ID].confirmedByLabel).toBe('Ada Admin');
    expect(byId[HAND_ID].confirmedByLabel).toBeNull();
    expect(byId[REGISTERED_ID].registration).toMatchObject({
      schemaVersion: 'rh.knowledge-source.registration-state/1',
      fingerprint: { sha256: FINGERPRINT, confirmation: 'typed' },
      channel: { credentialReference: 'knowledge-source/registered', resolves: true },
    });
  });

  it('lists every capable source regardless of the caller\'s selector: it never asks for the queryable set', async () => {
    await get('/knowledge-source-administration');
    expect(listQueryable).not.toHaveBeenCalled();
    expect(knowledgeSourceService.listKnowledgeCapableSources).toHaveBeenCalledTimes(1);
  });
});

describe('(S) the status gate and its two audiences', () => {
  it('refuses the legacy API key, whatever the id', async () => {
    auth = API_KEY;
    for (const id of [REGISTERED_ID, HIDDEN_ID, 'not-a-uuid']) {
      const answer = await get(`/knowledge-source-status/${id}`);
      expect({ id, status: answer.status, code: answer.body?.code }).toEqual({ id, status: 403, code: 'KNOWLEDGE_SOURCE_STATUS_REQUIRES_SESSION' });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ['a root bearer', ROOT_BEARER],
    ['an Account bearer', ACCOUNT_BEARER],
  ])('refuses %s whose principal chain does not resolve (E548), whatever the id, before any read', async (_label, who) => {
    auth = who;
    for (const id of [REGISTERED_ID, HIDDEN_ID, 'not-a-uuid']) {
      const answer = await get(`/knowledge-source-status/${id}`);
      expect({ id, status: answer.status, code: answer.body?.code }).toEqual({ id, status: 403, code: 'PRINCIPAL_REQUIRED' });
    }
    expect(query).not.toHaveBeenCalled();
    expect(listQueryable).not.toHaveBeenCalled();
  });

  it('reads the ESTATE for an administrator or root session: the SQL carries no Account', async () => {
    for (const who of [ADMIN, ROOT_SESSION]) {
      auth = who;
      query.mockClear();
      const answer = await get(`/knowledge-source-status/${HIDDEN_ID}`);
      expect(answer.status).toBe(200);
      expect(answer.body.audience).toBe('estate');
      const audit = query.mock.calls.filter(([sql]) => /knowledge_(search|get)_audit/.test(String(sql)));
      expect(audit).toHaveLength(2);
      for (const [sql, params] of audit) {
        expect(String(sql)).not.toContain('caller_principal_id');
        expect(params).toHaveLength(2);
        expect(params[0]).toBe(HIDDEN_ID);
      }
    }
    expect(listQueryable).not.toHaveBeenCalled();
  });

  it('reads only the viewer\'s OWN rows for any other session: the SQL carries the session\'s Account', async () => {
    auth = EDITOR;
    const answer = await get(`/knowledge-source-status/${REGISTERED_ID}`);
    expect(answer.status).toBe(200);
    expect(answer.body.audience).toBe('own');
    const audit = query.mock.calls.filter(([sql]) => /knowledge_(search|get)_audit/.test(String(sql)));
    expect(audit).toHaveLength(2);
    for (const [sql, params] of audit) {
      expect(String(sql)).toContain('caller_principal_id = $3');
      expect(params[0]).toBe(REGISTERED_ID);
      expect(params[2]).toBe(ACCOUNT_B);
    }
    expect(knowledgeSourceService.listKnowledgeCapableSources).not.toHaveBeenCalled();
  });

  it("reads a parentless Account's OWN principal chain (E574): the SQL walks the Account's own subtree, with the session's Account bound", async () => {
    auth = EDITOR_ACCOUNT;
    const answer = await get(`/knowledge-source-status/${REGISTERED_ID}`);
    expect(answer.status).toBe(200);
    expect(answer.body.audience).toBe('own');
    const audit = query.mock.calls.filter(([sql]) => /knowledge_(search|get)_audit/.test(String(sql)));
    expect(audit).toHaveLength(2);
    for (const [sql, params] of audit) {
      expect(String(sql)).toContain(`caller_principal_id IN (${accountSubtreeSql('$3')})`);
      expect(params).toEqual([REGISTERED_ID, expect.any(Date), ACCOUNT_B]);
    }
  });

  it('reads only its own principal for a session that resolved to a parented principal, never a subtree', async () => {
    auth = CONNECTOR_SESSION;
    const answer = await get(`/knowledge-source-status/${REGISTERED_ID}`);
    expect(answer.status).toBe(200);
    expect(answer.body.audience).toBe('own');
    const audit = query.mock.calls.filter(([sql]) => /knowledge_(search|get)_audit/.test(String(sql)));
    expect(audit).toHaveLength(2);
    for (const [sql, params] of audit) {
      expect(String(sql)).toContain('caller_principal_id = $3');
      expect(String(sql)).not.toContain('WITH RECURSIVE');
      expect(params).toEqual([REGISTERED_ID, expect.any(Date), CONNECTOR_ID]);
    }
  });

  it('reads only its own principal for a parentless session principal that is not an Account (a Group), never a subtree', async () => {
    auth = GROUP_SESSION;
    const answer = await get(`/knowledge-source-status/${REGISTERED_ID}`);
    expect({ status: answer.status, audience: answer.body?.audience }).toEqual({ status: 200, audience: 'own' });
    const audit = query.mock.calls.filter(([sql]) => /knowledge_(search|get)_audit/.test(String(sql)));
    expect(audit).toHaveLength(2);
    for (const [sql, params] of audit) {
      expect(String(sql)).not.toContain('WITH RECURSIVE');
      expect(params).toEqual([REGISTERED_ID, expect.any(Date), CONNECTOR_ID]);
    }
  });

  it('walks the SAME subtree as the recorded figures: one shared helper, never a copy', () => {
    expect(searchStatusSql('account')).toContain(`IN (${accountSubtreeSql('$3')})`);
    expect(sourceSearchSql('account')).toContain(`IN (${accountSubtreeSql('$4')})`);
    // The walk is written once: neither figure read restates it, and both take it from the shared module.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pathModule = require('path');
    for (const file of ['KnowledgeSourceStatus.ts', 'KnowledgeStatistics.ts']) {
      const text: string = fs.readFileSync(pathModule.join(__dirname, '..', 'services', file), 'utf8');
      expect({ file, restates: /WITH RECURSIVE|parent_principal_id/.test(text) }).toEqual({ file, restates: false });
      expect({ file, shares: text.includes("from './KnowledgeOwnAudience'") }).toEqual({ file, shares: true });
    }
  });

  it('lets NO request parameter, header or body choose the arm or the Account', async () => {
    for (const who of [EDITOR, EDITOR_ACCOUNT, CONNECTOR_SESSION]) {
      auth = who;
      query.mockClear();
      const answer = await get(`/knowledge-source-status/${REGISTERED_ID}?audience=estate&account=${ACCOUNT_A}&callerPrincipalId=${ACCOUNT_A}&all=1`);
      expect(answer.body.audience).toBe('own');
      for (const [, params] of query.mock.calls) expect(params).not.toContain(ACCOUNT_A);
    }
  });

  it('refuses a non-administrator session with no resolved principal rather than reading the estate', async () => {
    auth = { ...EDITOR, principal: undefined };
    const answer = await get(`/knowledge-source-status/${REGISTERED_ID}`);
    expect({ status: answer.status, code: answer.body?.code }).toEqual({ status: 403, code: 'PRINCIPAL_REQUIRED' });
    expect(query).not.toHaveBeenCalled();
  });
});

describe('(N) a source the viewer may not address answers one 404', () => {
  it('answers the byte-identical body for a hidden, an unknown and a malformed id (own arm)', async () => {
    auth = EDITOR;
    const answers = [];
    for (const id of [HIDDEN_ID, '44444444-0000-4000-8000-0000000000ff', 'not-a-uuid', BOARD_ID]) {
      answers.push(await get(`/knowledge-source-status/${id}`));
    }
    expect(answers.map((a) => a.status)).toEqual([404, 404, 404, 404]);
    expect(new Set(answers.map((a) => a.text)).size).toBe(1);
    expect(answers[0].body.code).toBe('KNOWLEDGE_SOURCE_NOT_FOUND');
    expect(query).not.toHaveBeenCalled();
  });

  it('answers the same 404 for an unknown or malformed id on the estate arm', async () => {
    auth = ADMIN;
    const unknown = await get('/knowledge-source-status/44444444-0000-4000-8000-0000000000ff');
    const malformed = await get('/knowledge-source-status/not-a-uuid');
    expect([unknown.status, malformed.status]).toEqual([404, 404]);
    expect(unknown.text).toBe(malformed.text);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('(C) the outcome classes of the design', () => {
  const searchRow = (cls: string | null, n: number, hoursAgo: number) => ({ class: cls, n, last_at: recent(hoursAgo) });

  it('folds the search and get rows into reached, source failure and refused-for-caller', async () => {
    searchRows = [searchRow('reached', 5, 3), searchRow('sourceFailure', 2, 1), searchRow('refusedForCaller', 1, 7)];
    getRows = [searchRow('reached', 4, 2), searchRow('sourceFailure', 3, 9), searchRow('refusedForCaller', 6, 30)];
    const answer = await get(`/knowledge-source-status/${HAND_ID}`);
    expect(answer.body).toMatchObject({
      success: true, schemaVersion: 'rh.knowledge-source.status/1', sourceId: HAND_ID, audience: 'estate', windowDays: 7,
      reached: { searches: 5, gets: 4, lastAt: recent(2).toISOString() },
      sourceFailure: { searches: 2, gets: 3, lastAt: recent(1).toISOString() },
      refusedForCaller: { searches: 1, gets: 6, lastAt: recent(7).toISOString() },
    });
    expect(answer.body.recordedBy).toMatch(/audit write failed is not counted/);
  });

  it('shows "none" as zero counts and a null time, never a missing class', async () => {
    const answer = await get(`/knowledge-source-status/${HAND_ID}`);
    for (const cls of ['reached', 'sourceFailure', 'refusedForCaller']) {
      expect(answer.body[cls]).toEqual({ searches: 0, gets: 0, lastAt: null });
    }
  });

  it('does not count a row the SQL left unclassified (not dialled)', async () => {
    searchRows = [searchRow(null, 40, 1), searchRow('reached', 1, 1)];
    getRows = [searchRow(null, 9, 1)];
    const answer = await get(`/knowledge-source-status/${HAND_ID}`);
    expect(answer.body.reached).toMatchObject({ searches: 1, gets: 0 });
    expect(answer.body.sourceFailure.searches + answer.body.refusedForCaller.searches).toBe(0);
  });

  it('windows the read to seven days and passes the window start as a bound parameter', async () => {
    await get(`/knowledge-source-status/${HAND_ID}`);
    const [, params] = query.mock.calls.find(([sql]) => /knowledge_search_audit/.test(String(sql)))!;
    const since = params[1] as Date;
    const ageDays = (Date.now() - since.getTime()) / 86_400_000;
    expect(ageDays).toBeGreaterThan(6.99);
    expect(ageDays).toBeLessThan(7.01);
  });

  it('classes the outcomes by the design table, in the SQL the endpoint runs', () => {
    const search = searchStatusSql('estate');
    expect(search).toMatch(/'answered' AND COALESCE\(e->>'invalidResults', 'false'\) <> 'true' THEN 'reached'/);
    expect(search).toMatch(/'answered' THEN 'sourceFailure'/);
    expect(search).toMatch(/IN \('timedOut', 'unavailable'\) THEN 'sourceFailure'/);
    expect(search).toMatch(/= 'refusedBySource' THEN 'refusedForCaller'/);
    expect(search).not.toMatch(/skipped|refusedByPolicy/);
    const gets = getStatusSql('estate');
    expect(gets).toMatch(/IN \('ok', 'not_modified', 'content_changed'\) THEN 'reached'/);
    expect(gets).toMatch(/IN \('transport', 'source_response_invalid'\) THEN 'sourceFailure'/);
    expect(gets).toMatch(/= 'source_refused' THEN 'refusedForCaller'/);
    expect(gets).not.toMatch(/not_authorized/);
  });
});

describe('(A) aggregates only', () => {
  it('lets no row field out: injected extra columns never reach the body', async () => {
    searchRows = [{
      class: 'reached', n: 2, last_at: recent(1),
      query_text: 'LEAK-QUERY-TEXT', audit_ref: 'ka_LEAKAUDITREF', caller_principal_id: ACCOUNT_A,
      caller_credential_id: 'LEAK-CREDENTIAL', fanout: [{ resultCount: 77 }], resultCount: 77,
    }];
    getRows = [{ class: 'reached', n: 1, last_at: recent(1), ref_sha256: 'LEAK-REF-HASH', compartment: 'LEAK-COMPARTMENT' }];
    const answer = await get(`/knowledge-source-status/${HAND_ID}`);
    expect(answer.status).toBe(200);
    for (const leak of ['LEAK-QUERY-TEXT', 'ka_LEAKAUDITREF', 'LEAK-CREDENTIAL', 'LEAK-REF-HASH', 'LEAK-COMPARTMENT', 'resultCount', 'query_text', 'audit_ref', ACCOUNT_A]) {
      expect(answer.text).not.toContain(leak);
    }
    expect(Object.keys(answer.body).sort()).toEqual([
      'audience', 'lifecyclePin', 'reached', 'recordedBy', 'refusedForCaller', 'schemaVersion', 'sourceFailure', 'sourceId', 'success', 'windowDays', 'windowStart',
    ]);
  });

  it('selects, in both SQL statements and both arms, only a class, a count and a maximum time', () => {
    for (const sql of (['estate', 'account', 'principal'] as const).flatMap((arm) => [searchStatusSql(arm), getStatusSql(arm)])) {
      const select = sql.slice(sql.indexOf('SELECT'), sql.indexOf('FROM')).replace(/CASE[\s\S]*?END/, 'CASE');
      expect(select.replace(/\s+/g, ' ').trim()).toMatch(/^SELECT CASE AS class, count\(\*\)::int AS n, max\((a\.)?occurred_at\) AS last_at$/);
      expect(sql).toMatch(/GROUP BY 1$/);
    }
  });
});
