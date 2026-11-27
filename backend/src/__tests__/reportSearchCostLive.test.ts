/**
 * Row 2086755: A REPORT SEARCH READS EACH MATCHING BODY ONCE.
 *
 * `GET /reports?q=` (and MCP `relayhall_report_search`, which dispatches to it)
 * matched `q` with `r.title ILIKE $q OR r.content ILIKE $q` in THREE
 * statements: the candidate read that feeds the authorization narrowing, the
 * COUNT, and the page. In a UTF-8 database PostgreSQL's ILIKE lowercases the
 * whole body before it matches, so each statement detoasted and lowercased
 * every Report body. Measured on a seeded database of production shape
 * (7,961 Reports, 182 MB of bodies, 4,000 Tasks): one pass costs about 710 ms,
 * and a search for a term most bodies contain cost 2,150-2,450 ms, three
 * passes; the authorization pass for an administrator's Connector cost 8-13 ms.
 * The repair decides the text match once, in the candidate read: the COUNT and
 * the page keep every other conjunct and add `r.id = ANY(visible)`, and every
 * visible id is a candidate the text match already admitted. Measured after:
 * 730-830 ms, one pass, with identical ids, order and totals for eight callers.
 *
 * What it pins, through the production `/reports` router and auth middleware:
 *   1. THE RESULT. For an administrator's Connector and for an ordinary
 *      Account's Connector, the first, a middle and the last page of a search
 *      return exactly the ids, order and total an independent SQL oracle
 *      gives, so the narrowing and the text match both still bind.
 *   2. THE COST. The median wall time of the search is under 1.8 times the
 *      median of ONE text pass over the same table (the candidate predicate as
 *      a bare COUNT). Three passes measured 3.0 times; one pass plus the
 *      authorization, the page and HTTP measured 1.05 times. A ratio, not a
 *      millisecond bound, so a slower runner moves both sides. A vacuity guard
 *      requires the single pass to take at least 60 ms, or the bodies were too
 *      small for the ratio to mean anything.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS - never skips - without it.
 * It writes four principals and 1,500 Reports (about 36 MB of bodies), and
 * deletes the Reports afterwards. Excluded from the default run by
 * `testPathIgnorePatterns`; run by `npm run test:report-search-cost`.
 */
import http from 'http';
import crypto from 'crypto';
import { isScaleFixtureHost } from '../../scripts/scale-fixture-host';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) throw new Error('RELAYHALL_TEST_DB_URL is required; this gate never skips');
const parsed = new URL(TEST_DB_URL);
const database = parsed.pathname.replace(/^\//, '');
if (!database || ['relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'relayhall'].includes(database)
  || !isScaleFixtureHost(parsed.hostname, database, process.env.CI)) {
  throw new Error('RELAYHALL_TEST_DB_URL must name a disposable local database');
}
Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const reports = require('../routes/reports').default;
const { apiErrorHandler } = require('../utils/apiErrors');
const { principalService } = require('../services/PrincipalService');
jest.setTimeout(600000);

const REPORTS = 1500;
const MAX_RATIO = 1.8;
const tag = 'rsc' + crypto.randomBytes(5).toString('hex');
/** In nine bodies of ten and in no title, so a search reaches the bodies. */
const term = `${tag}-needle`;
let server: http.Server;
let origin = '';
const callers: Record<'admin' | 'user', { principal: string; account: string; auth: string }> = {} as any;

async function connector(accountHandle: string, role: string): Promise<{ principal: string; account: string; auth: string }> {
  const account = (await pool.query(
    "INSERT INTO principals(kind,handle,display_name,status,role) VALUES('human',$1,$1,'active',$2) RETURNING id",
    [accountHandle, role])).rows[0].id;
  const principal = (await pool.query(
    "INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,purpose,own_expression) VALUES('service',$1,$1,'active',$2,'report search cost fixture',$3) RETURNING id",
    [`${accountHandle}-c`, account, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id;
  const credential = await principalService.issueCredential(
    { principalId: principal, scopes: ['reports:read'], transport: 'any' },
    { handle: 'report-search-cost-fixture', authMethod: 'system' });
  return { principal, account, auth: `Bearer ${credential.fullKey}` };
}

async function search(who: 'admin' | 'user', offset: number): Promise<{ ids: string[]; total: number }> {
  const response = await fetch(`${origin}/reports?q=${encodeURIComponent(term)}&limit=20&offset=${offset}`, {
    headers: { Authorization: callers[who].auth },
  });
  expect(response.status).toBe(200);
  const body: any = await response.json();
  return { ids: body.reports.map((report: any) => report.id), total: body.total };
}

/** The oracle: the live, active Reports whose title or body contains the term,
 * in the route's default order, narrowed to the caller's own Account when the
 * caller is not under an administrator. Written here, not read from the code. */
async function oracle(who: 'admin' | 'user'): Promise<string[]> {
  const rows = (await pool.query(
    `SELECT id FROM reports
      WHERE deleted_at IS NULL AND status = 'active'
        AND (title ILIKE $1 OR content ILIKE $1)
        AND ($2::uuid IS NULL OR account_owner_principal_id = $2::uuid)
      ORDER BY pinned DESC, created_at DESC, id DESC`,
    [`%${term}%`, who === 'admin' ? null : callers.user.account])).rows;
  return rows.map((row: any) => String(row.id));
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

beforeAll(async () => {
  expect((await pool.query('SELECT current_database() AS name')).rows[0].name).toBe(database);
  callers.admin = await connector(`${tag}-admin`, 'admin');
  callers.user = await connector(`${tag}-user`, 'user');
  // Bodies of about 24 KB of hex, as hard to compress as Report text; the term
  // sits in nine of ten. Half are the ordinary Account's, half the admin's.
  await pool.query(
    `INSERT INTO reports(title,content,tags,author,author_actor_id,author_principal_id,account_owner_principal_id,origin,visibility,status,pinned,created_at)
     SELECT $1 || ' report ' || g,
       (SELECT string_agg(md5($1 || g || ':' || k), ' ') FROM generate_series(1, 720) k)
         || CASE WHEN g % 10 <> 0 THEN ' ' || $2 ELSE '' END,
       ARRAY['report-search-cost'], 'fixture', CASE WHEN g % 2 = 0 THEN $3 ELSE $4 END,
       CASE WHEN g % 2 = 0 THEN $5::uuid ELSE $6::uuid END, CASE WHEN g % 2 = 0 THEN $5::uuid ELSE $6::uuid END,
       'api', 'private', 'active', g % 97 = 0, now() - (g || ' minutes')::interval
     FROM generate_series(1, $7::int) g`,
    [tag, term, `${tag}-admin`, `${tag}-user`, callers.admin.account, callers.user.account, REPORTS]);
  await pool.query('ANALYZE reports');
  const app = express();
  app.use(express.json());
  app.use('/reports', authMiddleware, sharedAuthorizationMiddleware, reports);
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.query('DELETE FROM reports WHERE title LIKE $1', [`${tag} report %`]).catch(() => undefined);
  await pool.end();
});

describe('a Report search reads each matching body once (2086755)', () => {
  it.each(['admin', 'user'] as const)('RSC the %s Connector gets the oracle ids, order and total on the first, a middle and the last page', async (who) => {
    const expected = await oracle(who);
    // Vacuity: the term reaches most bodies, and the ordinary Account is narrowed.
    expect(expected.length).toBeGreaterThan(who === 'admin' ? REPORTS * 0.85 : REPORTS * 0.4);
    if (who === 'user') expect(expected.length).toBeLessThanOrEqual(REPORTS * 0.5);
    const last = Math.floor((expected.length - 1) / 20) * 20;
    for (const offset of [0, Math.floor(expected.length / 40) * 20, last]) {
      const page = await search(who, offset);
      expect(page.total).toBe(expected.length);
      expect(page.ids).toEqual(expected.slice(offset, offset + 20));
    }
  });

  it('RSC the search costs under 1.8 single text passes over the table', async () => {
    const pass = async (): Promise<number> => {
      const started = process.hrtime.bigint();
      await pool.query(
        "SELECT count(*) FROM reports r WHERE r.deleted_at IS NULL AND r.status = 'active' AND (r.title ILIKE $1 OR r.content ILIKE $1)",
        [`%${term}%`]);
      return Number(process.hrtime.bigint() - started) / 1e6;
    };
    const searched = async (): Promise<number> => {
      const started = process.hrtime.bigint();
      await search('admin', 0);
      return Number(process.hrtime.bigint() - started) / 1e6;
    };
    await pass(); await searched(); // warm the cache for both sides alike
    const passes: number[] = [];
    const searches: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      passes.push(await pass());
      searches.push(await searched());
    }
    const single = median(passes);
    const whole = median(searches);
    // eslint-disable-next-line no-console
    console.log(`report search cost: one pass ${single.toFixed(1)} ms, search ${whole.toFixed(1)} ms, ratio ${(whole / single).toFixed(2)}`);
    expect(single).toBeGreaterThan(60);
    expect(whole / single).toBeLessThan(MAX_RATIO);
  });
});
