/**
 * F14 Knowledge pages, slice F14-3c (design ratified as E497, sections 3.1 and
 * 3.4): the status panel's recorded figures, GET /knowledge-source-statistics,
 * over the PRODUCTION router with no database.
 *
 *   (G) the audience gate: root and an administrator LOGIN session read the
 *       estate; every other session its own Account's rows and those of the
 *       Account's own Connectors and Agents (owner ruling E563), a session
 *       resolved to a parented principal only its own; EVERY rh_ bearer
 *       (a root bearer and an administrator's Connector included) its OWN
 *       principal's rows and never the estate; an unresolved bearer chain, a
 *       session with no principal and the legacy API key are refused before any
 *       read; no request parameter chooses the arm;
 *   (A) aggregates only: the SQL selects a day, a source id, a class and a
 *       count, nothing else, and the body carries exactly the documented keys;
 *   (C) the outcome classes are slice F14-3a's SQL, imported, never restated;
 *   (R) the share reached: a refusal is never in the denominator, nothing
 *       dialled is null, never zero;
 *   (D) queries per day: the seven UTC days ending today, zero-filled;
 *   (N) a source outside the caller's set never appears, and its id is never
 *       sent to the database.
 *
 * The real-PostgreSQL half is knowledgeStatisticsLive.test.ts.
 */
import express from 'express';
import http from 'http';

jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
jest.mock('../routes/knowledge', () => ({ listQueryableSources: jest.fn() }));

import { pool } from '../db/connection';
import { listQueryableSources } from '../routes/knowledge';
import { knowledgeSourceService } from '../services/KnowledgeSourceService';
import { knowledgeStatisticsRouter } from '../routes/knowledgeStatistics';
import { GET_CLASS_SQL, SEARCH_CLASS_SQL } from '../services/KnowledgeSourceStatus';
import {
  ACCOUNT_SUBTREE_DEPTH, accountSubtreeSql, queriesPerDaySql, shareReached, sourceGetSql, sourceSearchSql, statisticsWindowStart,
  type StatisticsArm,
} from '../services/KnowledgeStatistics';
import { MAX_CHAIN_DEPTH } from '../services/DelegationService';

const query = pool.query as jest.Mock;
const listQueryable = listQueryableSources as jest.Mock;

const BOARD_ID = '00000000-0000-4000-8000-0000000000b0';
const NOTES_ID = '11111111-0000-4000-8000-0000000000a1';
const HIDDEN_ID = '33333333-0000-4000-8000-0000000000a3';
const ACCOUNT_ADMIN = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ACCOUNT_EDITOR = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const CONNECTOR = '0e0e0e0e-0000-4000-8000-00000000000e';
const ROOT_SERVICE = '0f0f0f0f-0000-4000-8000-00000000000f';

const source = (id: string, slug: string) => ({ id, slug, name: `Source ${slug}`, description: '', inProcess: slug === 'board' });
const BOARD = source(BOARD_ID, 'board');
const NOTES = source(NOTES_ID, 'notes');
const HIDDEN = source(HIDDEN_ID, 'hidden');

const SESSION = (role: string, principalId: string | null, extra: Record<string, unknown> = {}) => ({
  authMethod: 'session', scopes: ['knowledge-contents:read'], userId: `u-${role}`, sessionRole: role,
  principal: principalId ? { id: principalId, handle: `u-${role}`, role, kind: 'human', parentPrincipalId: null } : undefined,
  ...extra,
});
const ADMIN = SESSION('admin', ACCOUNT_ADMIN);
const OPERATOR = SESSION('operator', ACCOUNT_ADMIN);
const ROOT_SESSION = SESSION('admin', ACCOUNT_ADMIN, { scopes: ['root'] });
const DASHBOARD_JWT = SESSION('admin', ACCOUNT_ADMIN, { authMethod: 'dashboard_jwt', sessionRole: null });
const EDITOR = SESSION('editor', ACCOUNT_EDITOR);
const NO_PRINCIPAL = SESSION('editor', null);
/** A login session that resolved to a PARENTED principal (a dashboard JWT naming a Connector): never a subtree. */
const PARENTED_SESSION = SESSION('editor', CONNECTOR, {
  authMethod: 'dashboard_jwt', sessionRole: null,
  principal: { id: CONNECTOR, handle: 'connector', role: 'editor', kind: 'service', parentPrincipalId: ACCOUNT_EDITOR },
});
/** A login session that resolved to a parentless principal that is not an Account (a Group): never a subtree. */
const UNPARENTED_GROUP_SESSION = SESSION('editor', CONNECTOR, {
  principal: { id: CONNECTOR, handle: 'group:readers', role: 'editor', kind: 'group', parentPrincipalId: null },
});
const API_KEY = { authMethod: 'legacy_api_key', scopes: ['root'], userId: 'api-key', principal: undefined };
/** An rh_ bearer of a Connector under `accountId`, with its verified chain: what the MCP ingress presents. */
const connectorOf = (accountId: string, role = 'admin') => ({
  authMethod: 'principal_api_key', scopes: ['knowledge-contents:read', 'services:read'], userId: 'connector', sessionRole: null,
  principal: { id: CONNECTOR, handle: 'connector', kind: 'service', status: 'active', parentPrincipalId: accountId, role },
  delegationLinks: [
    { principalId: CONNECTOR, kind: 'service', parentPrincipalId: accountId },
    { principalId: accountId, kind: 'human', parentPrincipalId: null },
  ],
});
/** A parentless service Account holding root, presented as a bearer. */
const ROOT_BEARER = {
  authMethod: 'principal_api_key', scopes: ['root'], userId: 'root-service', sessionRole: null,
  principal: { id: ROOT_SERVICE, handle: 'root-service', kind: 'service', status: 'active', parentPrincipalId: null, role: 'admin' },
};
/** A Connector whose chain the middleware did not verify. */
const UNRESOLVED_BEARER = { ...connectorOf(ACCOUNT_ADMIN), delegationLinks: [{ principalId: CONNECTOR, kind: 'service', parentPrincipalId: ACCOUNT_ADMIN }] };

let auth: Record<string, unknown> = ADMIN;
let server: http.Server;
let baseUrl: string;
let dayRows: Array<Record<string, unknown>> = [];
let searchRows: Array<Record<string, unknown>> = [];
let getRows: Array<Record<string, unknown>> = [];

beforeAll((done) => {
  const app = express();
  app.use(express.json());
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
  auth = ADMIN;
  dayRows = [];
  searchRows = [];
  getRows = [];
  query.mockImplementation(async (sql: string) => {
    if (/to_char/.test(sql)) return { rows: dayRows };
    if (/jsonb_array_elements/.test(sql)) return { rows: searchRows };
    if (/FROM knowledge_get_audit/.test(sql)) return { rows: getRows };
    throw new Error(`unexpected query: ${sql}`);
  });
  jest.spyOn(knowledgeSourceService, 'listKnowledgeCapableSources').mockResolvedValue([BOARD, NOTES, HIDDEN] as never);
  listQueryable.mockResolvedValue([BOARD, NOTES]);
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

const PATH = '/knowledge-source-statistics';
const auditCalls = () => query.mock.calls.filter(([sql]) => /knowledge_(search|get)_audit/.test(String(sql)));
const ownFilterCalls = () => auditCalls().filter(([sql]) => /caller_principal_id (= \$|IN \()/.test(String(sql)));
const subtreeCalls = () => auditCalls().filter(([sql]) => /caller_principal_id IN \(WITH RECURSIVE subtree/.test(String(sql)));
const ARMS: StatisticsArm[] = ['estate', 'account', 'principal'];

describe('(G) the audience gate', () => {
  it.each([
    ['an administrator session', ADMIN],
    ['an operator session', OPERATOR],
    ['a root session', ROOT_SESSION],
    ['the dashboard JWT of an administrator (the CLI login)', DASHBOARD_JWT],
  ])('%s reads the estate: the administrator source set, no caller filter', async (_label, who) => {
    auth = who;
    const answer = await get(PATH);
    expect({ status: answer.status, audience: answer.body?.audience }).toEqual({ status: 200, audience: 'estate' });
    expect(answer.body.sources.map((s: any) => s.sourceId)).toEqual([BOARD_ID, NOTES_ID, HIDDEN_ID]);
    expect(listQueryable).not.toHaveBeenCalled();
    expect(auditCalls()).toHaveLength(3);
    expect(ownFilterCalls()).toHaveLength(0);
  });

  it("reads the session's OWN Account subtree for any other session (E563), over its own queryable set", async () => {
    auth = EDITOR;
    const answer = await get(PATH);
    expect({ status: answer.status, audience: answer.body?.audience }).toEqual({ status: 200, audience: 'own' });
    expect(answer.body.sources.map((s: any) => s.sourceId)).toEqual([BOARD_ID, NOTES_ID]);
    expect(ownFilterCalls()).toHaveLength(3);
    // Every statement walks the stored chain from the session's own Account, the only principal it is given.
    expect(subtreeCalls()).toHaveLength(3);
    for (const [, params] of auditCalls()) expect((params as unknown[])[(params as unknown[]).length - 1]).toBe(ACCOUNT_EDITOR);
  });

  it('reads only its own principal for a session that resolved to a parented principal, never a subtree', async () => {
    auth = PARENTED_SESSION;
    const answer = await get(PATH);
    expect({ status: answer.status, audience: answer.body?.audience }).toEqual({ status: 200, audience: 'own' });
    expect(ownFilterCalls()).toHaveLength(3);
    expect(subtreeCalls()).toHaveLength(0);
    for (const [, params] of auditCalls()) {
      const values = params as unknown[];
      expect(values[values.length - 1]).toBe(CONNECTOR);
      expect(values).not.toContain(ACCOUNT_EDITOR);
    }
  });

  it('reads only its own principal for a parentless session principal that is not an Account (a Group), never a subtree', async () => {
    auth = UNPARENTED_GROUP_SESSION;
    const answer = await get(PATH);
    expect({ status: answer.status, audience: answer.body?.audience }).toEqual({ status: 200, audience: 'own' });
    expect(ownFilterCalls()).toHaveLength(3);
    expect(subtreeCalls()).toHaveLength(0);
  });

  it.each([
    ["an administrator's Connector", () => connectorOf(ACCOUNT_ADMIN, 'admin')],
    ["an editor's Connector", () => connectorOf(ACCOUNT_EDITOR, 'editor')],
    ['a root bearer', () => ROOT_BEARER],
  ])('%s never reads the estate: only the rows of its OWN principal, over its own queryable set', async (_label, who) => {
    auth = who();
    const answer = await get(PATH);
    expect({ status: answer.status, audience: answer.body?.audience }).toEqual({ status: 200, audience: 'own' });
    expect(knowledgeSourceService.listKnowledgeCapableSources).not.toHaveBeenCalled();
    expect(listQueryable).toHaveBeenCalledTimes(1);
    expect(ownFilterCalls()).toHaveLength(3);
    // A bearer never walks a subtree, a parentless root bearer included (E563: a credential reads its own rows only).
    expect(subtreeCalls()).toHaveLength(0);
    const own = (auth.principal as { id: string }).id;
    for (const [, params] of auditCalls()) {
      const values = params as unknown[];
      expect(values[values.length - 1]).toBe(own);
      // Never its Account's id: the figures are of the bearer's own searches.
      expect(values).not.toContain(ACCOUNT_ADMIN);
      expect(values).not.toContain(ACCOUNT_EDITOR);
    }
  });

  it.each([
    ['a bearer whose chain did not resolve', UNRESOLVED_BEARER, 'PRINCIPAL_REQUIRED'],
    ['a session with no resolved principal', NO_PRINCIPAL, 'PRINCIPAL_REQUIRED'],
    ['the legacy API key', API_KEY, 'KNOWLEDGE_STATISTICS_REQUIRES_SESSION'],
    ['the reports key', { ...API_KEY, authMethod: 'reports_read_key' }, 'KNOWLEDGE_STATISTICS_REQUIRES_SESSION'],
  ])('refuses %s before any read', async (_label, who, code) => {
    auth = who as Record<string, unknown>;
    const answer = await get(PATH);
    expect({ status: answer.status, code: answer.body?.code }).toEqual({ status: 403, code });
    expect(auditCalls()).toHaveLength(0);
    expect(listQueryable).not.toHaveBeenCalled();
  });

  it('lets NO request parameter, header or body choose the arm or the principal', async () => {
    auth = EDITOR;
    const plain = await get(PATH);
    query.mockClear();
    const forced = await get(`${PATH}?audience=estate&principal=${ACCOUNT_ADMIN}&callerPrincipalId=${ACCOUNT_ADMIN}&all=1`);
    expect(forced.body.audience).toBe('own');
    expect(forced.body.sources).toEqual(plain.body.sources);
    for (const [, params] of auditCalls()) expect(params as unknown[]).not.toContain(ACCOUNT_ADMIN);
  });
});

describe('(A) aggregates only', () => {
  it('selects only a day or a source id, a class and a count, in every statement and every arm', () => {
    for (const own of ARMS) {
      expect(queriesPerDaySql(own)).toMatch(/^SELECT to_char\(a\.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'\) AS day, count\(\*\)::int AS n\s+FROM knowledge_search_audit a\s/);
      expect(sourceSearchSql(own)).toMatch(/^SELECT lower\(e->>'sourceId'\) AS source_id, CASE[\s\S]+END AS class, count\(\*\)::int AS n\s+FROM knowledge_search_audit a\s/);
      expect(sourceGetSql(own)).toMatch(/^SELECT source_id::text AS source_id, CASE[\s\S]+END AS class, count\(\*\)::int AS n\s+FROM knowledge_get_audit\s/);
      for (const sql of [queriesPerDaySql(own), sourceSearchSql(own), sourceGetSql(own)]) {
        expect(sql).not.toMatch(/query_text|audit_ref|caller_credential_id|compartment|ref_sha256|resultCount|max\(|SELECT \*/);
      }
    }
  });

  it('answers exactly the documented keys, and each source and class exactly its own', async () => {
    searchRows = [{ source_id: NOTES_ID, class: 'reached', n: 2 }];
    const answer = await get(PATH);
    expect(Object.keys(answer.body).sort()).toEqual([
      'audience', 'days', 'recordedBy', 'schemaVersion', 'sources', 'success', 'timeZone', 'windowDays', 'windowStart',
    ]);
    expect(answer.body).toMatchObject({ schemaVersion: 'rh.knowledge.statistics/1', windowDays: 7, timeZone: 'UTC' });
    for (const row of answer.body.sources) {
      expect(Object.keys(row).sort()).toEqual(['inProcess', 'name', 'reached', 'refusedForCaller', 'shareReached', 'sourceFailure', 'sourceId']);
      for (const cls of ['reached', 'sourceFailure', 'refusedForCaller']) expect(Object.keys(row[cls]).sort()).toEqual(['gets', 'searches']);
    }
    for (const day of answer.body.days) expect(Object.keys(day).sort()).toEqual(['date', 'queries']);
    expect(answer.headers['cache-control']).toBe('private, no-store');
  });
});

describe('(F) every statement', () => {
  const statements: Array<[string, (arm: StatisticsArm) => string, string]> = [
    ['the queries per day', queriesPerDaySql, '$3'],
    ['the searches per source', sourceSearchSql, '$4'],
    ['the gets per source', sourceGetSql, '$4'],
  ];
  it.each(statements)("filters %s by the caller's own principal in the principal arm, and never in the estate", (_label, sql, param) => {
    expect(sql('principal')).toContain(`caller_principal_id = ${param}\n`);
    expect(sql('principal')).not.toMatch(/WITH RECURSIVE/);
    expect(sql('estate')).not.toMatch(/caller_principal_id/);
  });
  it.each(statements)("filters %s by the Account's own subtree in the account arm (E563)", (_label, sql, param) => {
    expect(sql('account')).toContain(`caller_principal_id IN (${accountSubtreeSql(param)})`);
    expect(sql('account')).not.toContain(`caller_principal_id = ${param}`);
  });
  it.each(statements)('bounds %s by the window start in every arm', (_label, sql) => {
    for (const own of ARMS) expect(sql(own)).toMatch(/ WHERE (a\.)?occurred_at >= \$1\n/);
  });
  it.each(statements)('bounds %s by the moment of the read in every arm, so a future-dated row counts nowhere', (_label, sql) => {
    for (const own of ARMS) expect(sql(own)).toMatch(/\n {3}AND (a\.)?occurred_at <= \$2(\n|$)/);
  });
});

describe('(S) the Account subtree (owner ruling E563)', () => {
  it('starts only at the given principal, only when it is parentless, and walks down by parent to the chain depth', () => {
    const sql = accountSubtreeSql('$9');
    expect(sql).toContain('WHERE p.id = $9 AND p.parent_principal_id IS NULL');
    expect(sql).toContain('JOIN principals c ON c.parent_principal_id = s.id');
    expect(sql).toContain(`WHERE s.depth < ${MAX_CHAIN_DEPTH - 1}`);
    // Owner ruling E577: below the Account the walk follows Connectors and Agents only, by principal kind.
    expect(sql).toContain("AND c.kind IN ('service', 'agent')");
    expect(ACCOUNT_SUBTREE_DEPTH).toBe(MAX_CHAIN_DEPTH - 1);
    // The only parameter is the one it is given: nothing else names a principal.
    expect(sql.match(/\$\d+/g)).toEqual(['$9']);
  });
});

describe('(K) the own source list needs the knowledge-sources ceiling (review round 1, B1)', () => {
  it.each([
    ['a Connector holding services:read only', { ...connectorOf(ACCOUNT_EDITOR, 'editor'), scopes: ['services:read'] }],
    ['a session without knowledge-contents:read', { ...EDITOR, scopes: ['services:read'] }],
  ])('%s gets its own queries per day and NO source, and its source list is never read', async (_label, who) => {
    auth = who as Record<string, unknown>;
    dayRows = [{ day: new Date().toISOString().slice(0, 10), n: 3 }];
    searchRows = [{ source_id: NOTES_ID, class: 'reached', n: 5 }];
    const answer = await get(PATH);
    expect({ status: answer.status, audience: answer.body?.audience, sources: answer.body?.sources }).toEqual({ status: 200, audience: 'own', sources: [] });
    expect(answer.body.days[6].queries).toBe(3);
    expect(listQueryable).not.toHaveBeenCalled();
    expect(answer.text).not.toContain(NOTES_ID);
    expect(answer.text).not.toContain(BOARD_ID);
  });

  it('the same caller with knowledge-contents:read lists its own sources', async () => {
    auth = connectorOf(ACCOUNT_EDITOR, 'editor');
    const answer = await get(PATH);
    expect(answer.body.sources.map((s: any) => s.sourceId)).toEqual([BOARD_ID, NOTES_ID]);
  });
});

describe('(C) the outcome classes are the reachability read\'s own', () => {
  it('runs the F14-3a class SQL verbatim, in every arm', () => {
    for (const own of ARMS) {
      expect(sourceSearchSql(own)).toContain(SEARCH_CLASS_SQL);
      expect(sourceGetSql(own)).toContain(GET_CLASS_SQL);
    }
  });
});

describe('(R) the share reached', () => {
  it('is reached over reached plus source failures, searches and gets together; a refusal is never in it', async () => {
    searchRows = [
      { source_id: NOTES_ID, class: 'reached', n: 3 },
      { source_id: NOTES_ID, class: 'sourceFailure', n: 1 },
      { source_id: NOTES_ID, class: 'refusedForCaller', n: 6 },
      { source_id: NOTES_ID, class: null, n: 9 },
    ];
    getRows = [{ source_id: NOTES_ID, class: 'reached', n: 1 }, { source_id: NOTES_ID, class: 'sourceFailure', n: 1 }];
    const answer = await get(PATH);
    const notes = answer.body.sources.find((s: any) => s.sourceId === NOTES_ID);
    expect(notes).toMatchObject({
      reached: { searches: 3, gets: 1 }, sourceFailure: { searches: 1, gets: 1 }, refusedForCaller: { searches: 6, gets: 0 },
      shareReached: 0.6667,
    });
  });

  it('is null, never zero, when nothing was dialled; zero only when every dialled request failed', () => {
    expect(shareReached({ searches: 0, gets: 0 }, { searches: 0, gets: 0 })).toBeNull();
    expect(shareReached({ searches: 0, gets: 0 }, { searches: 2, gets: 0 })).toBe(0);
    expect(shareReached({ searches: 1, gets: 0 }, { searches: 0, gets: 0 })).toBe(1);
  });

  it('a source that only refused the caller has no share, and its refusals are counted on their own', async () => {
    searchRows = [{ source_id: NOTES_ID, class: 'refusedForCaller', n: 4 }];
    const answer = await get(PATH);
    const notes = answer.body.sources.find((s: any) => s.sourceId === NOTES_ID);
    expect(notes).toMatchObject({ refusedForCaller: { searches: 4, gets: 0 }, shareReached: null });
  });
});

describe('(D) queries per day', () => {
  it('lists the seven UTC days ending today, zero-filled, from midnight UTC six days ago', async () => {
    const today = new Date().toISOString().slice(0, 10);
    dayRows = [{ day: today, n: 4 }];
    const answer = await get(PATH);
    expect(answer.body.days).toHaveLength(7);
    expect(answer.body.days[6]).toEqual({ date: today, queries: 4 });
    expect(answer.body.days.slice(0, 6).every((d: any) => d.queries === 0)).toBe(true);
    expect(answer.body.windowStart).toBe(`${answer.body.days[0].date}T00:00:00.000Z`);
    const dates = answer.body.days.map((d: any) => Date.parse(`${d.date}T00:00:00Z`));
    for (let i = 1; i < dates.length; i++) expect(dates[i] - dates[i - 1]).toBe(24 * 3600_000);
  });

  it('starts the window at midnight UTC of the sixth day before today, whatever the hour', () => {
    expect(statisticsWindowStart(new Date('2026-10-27T23:59:59.000Z')).toISOString()).toBe('2026-10-21T00:00:00.000Z');
    expect(statisticsWindowStart(new Date('2026-10-27T00:00:00.000Z')).toISOString()).toBe('2026-10-21T00:00:00.000Z');
  });
});

describe('(N) a source outside the caller\'s set', () => {
  it('never appears and its id is never sent to the database, even if a row names it', async () => {
    auth = EDITOR;
    searchRows = [{ source_id: HIDDEN_ID, class: 'reached', n: 5 }];
    const answer = await get(PATH);
    expect(answer.text).not.toContain(HIDDEN_ID);
    for (const [, params] of auditCalls()) expect(JSON.stringify(params)).not.toContain(HIDDEN_ID);
  });
});
