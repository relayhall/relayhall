/**
 * Row 2086773 (holding card da3419ee): A REPORT LIST, SEARCH OR COUNT COMPILES NO JIT CODE.
 *
 * The narrowing every Report collection read runs (`ReportVisibility`,
 * narrowing 1: the shared predicate with its restricted-link guard, over every
 * candidate Report) is one statement whose ESTIMATED cost grows with the board.
 * On a seeded board it passed PostgreSQL's default JIT thresholds, and a
 * non-administrator's `GET /reports`, `GET /reports?q=` and the dashboard's
 * `reportCount` each spent about 8 s compiling (JIT 7986 ms of 8272 ms) for a
 * statement that runs in 0.1-0.4 s without JIT. A database configured with
 * `jit = off` never saw it; a default PostgreSQL (a fresh or public install, CI)
 * did. The repair runs that statement in its own READ ONLY transaction with
 * `SET LOCAL jit = off` (`reportReadDatabase`), as the Timeline, the board and
 * product metrics, the Access Explorer and the authority preview already do.
 *
 * What it pins, through the production routers and auth middleware, for a
 * non-administrator Account's login session:
 *   1. THE PATH. The default list, the search (`?q=`) and the count
 *      (`/dashboard/summary`) each send the Report narrowing, guard included,
 *      through that executor, and still answer correctly: the caller's own and
 *      the open shared Report are listed and counted, the shared Report linked
 *      to a restricted Task and another Account's private Report are not.
 *   2. THE PLAN, on a connection that compiles everything (`jit = on`,
 *      `jit_above_cost = 0`), so it does not depend on the board's size: each
 *      captured statement, EXPLAINed through the same executor, plans and runs
 *      with NO JIT block, inside a read-only transaction whose `jit` is `off`.
 *      The vacuity control: the same EXPLAIN on that connection outside the
 *      executor HAS a JIT block, so the connection really compiles.
 *   3. THE PLAN, at this database's own JIT posture: no JIT block through the
 *      executor and an execution under 2 s. The same statement outside the
 *      executor is measured and printed, not asserted: on a fresh database it
 *      stays under the thresholds, on a seeded one it compiles for seconds.
 *
 * How it coexists with `authorizationPlannerCostLive`: that suite holds a TASK
 * point decision to an estimate under `jit_above_cost` with JIT ON at default
 * thresholds, because a point decision is fixed by its plan. This suite covers
 * the Report collection narrowing, whose estimate scales with the candidate
 * Reports by design; only that one statement turns JIT off, and the Task
 * decision path is untouched.
 *
 * The drill `scripts/dashboard-authorization-mutation-drill.ts` reddens it by
 * removing the `SET LOCAL jit = off` (M19) and by sending the narrowing back to
 * the pool (M20).
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS - never skips - without it,
 * and it needs a server built with JIT support (the vacuity control). It writes
 * two Accounts, two Tasks and four Reports. Excluded from the default run by
 * `testPathIgnorePatterns`; run by `npm run test:report-read-jit`.
 */
import http from 'http';
import crypto from 'crypto';
import { isScaleFixtureHost } from '../../scripts/scale-fixture-host';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) throw new Error('RELAYHALL_TEST_DB_URL is required; this gate never skips');
const parsed = new URL(TEST_DB_URL);
const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
if (!database || ['relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'relayhall'].includes(database)
  || !isScaleFixtureHost(parsed.hostname, database, process.env.CI)) {
  throw new Error('RELAYHALL_TEST_DB_URL must name a disposable local database');
}
Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  // The shipped Compose default: Report reads follow Projects, so the restricted-link guard is in the predicate.
  RELAYHALL_REPORTS_PROJECT_ACCESS: 'on',
});
/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { Pool } = require('pg');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const reportVisibility = require('../services/ReportVisibility');
/* eslint-enable @typescript-eslint/no-var-requires */
jest.setTimeout(600_000);

type Surface = 'list' | 'search' | 'count';
interface Captured { text: string; params: any[] }

const RUN = `rrj${crypto.randomBytes(5).toString('hex')}`;
const MAX_EXECUTION_MS = 2000;
let server: http.Server;
let origin = '';
let cookie = '';
const R: Record<'mine' | 'open' | 'restricted' | 'other', string> = {} as any;
const created = { principals: [] as string[], tasks: [] as string[], reports: [] as string[] };
/** The largest Report narrowing each surface sent through the executor. */
const statements: Partial<Record<Surface, Captured>> = {};
const answers: Partial<Record<Surface, any>> = {};
const captured: Partial<Record<Surface, Captured[]>> = {};

async function human(name: string): Promise<string> {
  const id = String((await pool.query(
    "INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id",
    [`${RUN}-${name}`])).rows[0].id);
  created.principals.push(id);
  return id;
}
async function task(owner: string, restricted: boolean): Promise<string> {
  const id = String((await pool.query(
    `INSERT INTO tasks (title, status, visibility, account_owner_principal_id, restricted_access)
     VALUES ($1, 'todo', 'private', $2, $3) RETURNING id`,
    [`${RUN} task ${restricted ? 'restricted' : 'open'}`, owner, restricted])).rows[0].id);
  created.tasks.push(id);
  return id;
}
async function report(name: string, owner: string, visibility: string, sourceTaskId: string | null): Promise<string> {
  const id = String((await pool.query(
    `INSERT INTO reports (title, content, tags, author, author_principal_id, account_owner_principal_id,
                          visibility, task_ids, source_task_id, origin, status)
     VALUES ($1, 'report read jit fixture', ARRAY[$2], 'fixture', $3, $3, $4, '{}'::uuid[], $5, 'api', 'active') RETURNING id`,
    [`${RUN} ${name}`, RUN, owner, visibility, sourceTaskId])).rows[0].id);
  created.reports.push(id);
  return id;
}

async function get(path: string): Promise<any> {
  const response = await fetch(`${origin}${path}`, { headers: { Cookie: cookie } });
  const body: any = await response.json();
  if (response.status !== 200) throw new Error(`GET ${path} answered ${response.status}: ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

/** One surface, with every statement it sent through the Report executor recorded. */
async function through(surface: Surface, path: string): Promise<void> {
  // A spy without an implementation calls through: the statement still runs on the executor.
  const spy = jest.spyOn(reportVisibility.reportRead, 'query');
  let seen: Captured[] = [];
  try {
    const started = process.hrtime.bigint();
    answers[surface] = await get(path);
    // eslint-disable-next-line no-console
    console.log(`report read jit: ${surface} ${path.split('?')[0]} answered in ${(Number(process.hrtime.bigint() - started) / 1e6).toFixed(1)} ms`);
  } finally {
    seen = spy.mock.calls.map((args: any[]) => ({ text: String(args[0]), params: (args[1] ?? []) as any[] }));
    spy.mockRestore();
  }
  captured[surface] = seen;
  const reportStatements = seen.filter((entry) => /\bFROM reports\b/.test(entry.text));
  if (reportStatements.length > 0) {
    statements[surface] = reportStatements.reduce((largest, entry) =>
      ((entry.params[0] as unknown[] | undefined)?.length ?? 0) > ((largest.params[0] as unknown[] | undefined)?.length ?? 0) ? entry : largest);
  }
}

interface PlanSummary { jit: boolean; cost: number; executionMs: number }
function summary(result: { rows: any[] }): PlanSummary {
  const root = result.rows[0]['QUERY PLAN'][0];
  return { jit: root.JIT !== undefined, cost: Number(root.Plan['Total Cost']), executionMs: Number(root['Execution Time']) };
}
const explain = (statement: Captured): [string, any[]] => [`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`, statement.params];

beforeAll(async () => {
  expect((await pool.query('SELECT current_database() AS name')).rows[0].name).toBe(database);
  const reader = await human('reader');
  const owner = await human('owner');
  const restrictedTask = await task(owner, true);
  R.mine = await report('mine', reader, 'private', null);
  R.open = await report('open shared', owner, 'shared', null);
  R.restricted = await report('shared on a restricted Task', owner, 'shared', restrictedTask);
  R.other = await report('another Account private', owner, 'private', null);
  cookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: reader })).token}`;
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.query('DELETE FROM reports WHERE id = ANY($1::uuid[])', [created.reports]).catch(() => undefined);
  await pool.query('DELETE FROM tasks WHERE id = ANY($1::uuid[])', [created.tasks]).catch(() => undefined);
  await pool.query('DELETE FROM auth_sessions WHERE principal_id = ANY($1::uuid[])', [created.principals]).catch(() => undefined);
  await pool.query('DELETE FROM principals WHERE id = ANY($1::uuid[])', [created.principals]).catch(() => undefined);
  await pool.end();
});

describe('a Report list, search or count compiles no JIT code (2086773)', () => {
  it('RRJ the list, the search and the count send the Report narrowing through the read-only, JIT-off executor', async () => {
    // The default list narrows every live Report, as the count does; the search narrows its matches.
    await through('list', '/reports?limit=100');
    await through('search', `/reports?limit=100&q=${RUN}`);
    await through('count', '/dashboard/summary');
    for (const surface of ['list', 'search', 'count'] as const) {
      expect({ surface, sent: (captured[surface] ?? []).length > 0 }).toEqual({ surface, sent: true });
      // The guard rides the statement: a non-administrator's narrowing carries the restricted-link test.
      expect({ surface, guard: /restricted_access/.test(statements[surface]?.text ?? '') }).toEqual({ surface, guard: true });
    }
    // The answers still narrow: exactly the caller's own and the open shared Report of the fixture.
    const filtered = await get(`/reports?limit=100&tags=${RUN}`);
    expect((filtered.reports as any[]).map((row) => String(row.id)).sort()).toEqual([R.mine, R.open].sort());
    expect(filtered.total).toBe(2);
    expect((answers.search.reports as any[]).map((row) => String(row.id)).sort()).toEqual([R.mine, R.open].sort());
    // The count answers the same population as the default list.
    expect(answers.count.summary.reportCount).toBe(answers.list.total);
    expect(answers.list.total).toBeGreaterThanOrEqual(2);
  });

  it('RRJ on a connection that compiles everything, each narrowing plans and runs with no JIT block through the executor', async () => {
    expect(Object.keys(statements).sort()).toEqual(['count', 'list', 'search']);
    const forced = new Pool({
      host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
      user: process.env.DB_USER, password: process.env.DB_PASSWORD, max: 1,
      options: '-c jit=on -c jit_above_cost=0 -c jit_inline_above_cost=-1 -c jit_optimize_above_cost=-1',
    });
    try {
      const probe = (await forced.query(
        "SELECT current_setting('jit') AS jit, current_setting('jit_above_cost') AS above, pg_jit_available() AS available")).rows[0];
      expect(probe).toEqual({ jit: 'on', above: '0', available: true });
      const executor = reportVisibility.reportReadDatabase(forced);
      const inside = (await executor.query(
        "SELECT current_setting('jit') AS jit, current_setting('transaction_read_only') AS read_only")).rows[0];
      expect(inside).toEqual({ jit: 'off', read_only: 'on' });
      for (const surface of ['list', 'search', 'count'] as const) {
        const plan = summary(await executor.query(...explain(statements[surface]!)));
        // eslint-disable-next-line no-console
        console.log(`report read jit: forced, ${surface} through the executor: cost ${plan.cost}, JIT ${plan.jit}, ${plan.executionMs.toFixed(1)} ms`);
        expect({ surface, jit: plan.jit }).toEqual({ surface, jit: false });
      }
      // Vacuity: outside the executor the very same statement compiles on this connection.
      const control = summary(await forced.query(...explain(statements.list!)));
      // eslint-disable-next-line no-console
      console.log(`report read jit: forced, list outside the executor: cost ${control.cost}, JIT ${control.jit}, ${control.executionMs.toFixed(1)} ms`);
      expect(control.jit).toBe(true);
      // The local setting ended with the executor's transaction.
      expect((await forced.query("SELECT current_setting('jit') AS jit")).rows[0].jit).toBe('on');
    } finally {
      await forced.end();
    }
  });

  it('RRJ at this database\'s own JIT posture, each narrowing has no JIT block and runs under 2 s through the executor', async () => {
    expect(Object.keys(statements).sort()).toEqual(['count', 'list', 'search']);
    const posture = (await pool.query(
      "SELECT current_setting('jit') AS jit, current_setting('jit_above_cost') AS above")).rows[0];
    const executor = reportVisibility.reportReadDatabase();
    for (const surface of ['list', 'search', 'count'] as const) {
      const statement = statements[surface]!;
      const outside = summary(await pool.query(...explain(statement)));
      const plan = summary(await executor.query(...explain(statement)));
      // eslint-disable-next-line no-console
      console.log(`report read jit: database jit=${posture.jit} jit_above_cost=${posture.above}, ${surface} over ${(statement.params[0] ?? []).length} Reports: `
        + `outside the executor cost ${outside.cost}, JIT ${outside.jit}, ${outside.executionMs.toFixed(1)} ms; `
        + `through it JIT ${plan.jit}, ${plan.executionMs.toFixed(1)} ms`);
      expect({ surface, jit: plan.jit }).toEqual({ surface, jit: false });
      expect(plan.executionMs).toBeLessThan(MAX_EXECUTION_MS);
    }
  });
});
