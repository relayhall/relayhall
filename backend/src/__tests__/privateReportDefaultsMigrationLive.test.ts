/**
 * 206_private_report_defaults.sql (card a4ee4a62; amendment to design v3 §3.2,
 * ratified E1006, Part 2, decided by E1004 (1) "A"): Reports with no Project
 * stay private by default, and the trigger and column default production
 * already carries are written into the code.
 *
 * Measured on a real disposable PostgreSQL database:
 * - the migrated database stores a NEW Report written with no visibility, or
 *   with `default` (as `POST /reports` writes it), as `private`; `shared` stays;
 * - on the production shape (the objects already exist) the file is a no-op:
 *   the schema fingerprint and every Report row are unchanged;
 * - on the development / fresh shape (no trigger, no function, default
 *   `default`) the file creates exactly production's trigger, function body and
 *   column default, rewrites no row, and a second pass changes nothing.
 *
 * Every replay of the file runs inside a transaction that is always rolled
 * back (ROLLBACK, support/migrationReplay.ts), so the shared database the next
 * suite meets is the one found. Excluded by `testPathIgnorePatterns`;
 * `npm run test:report-link` runs it.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import http from 'http';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) throw new Error('privateReportDefaultsMigrationLive.test.ts requires RELAYHALL_TEST_DB_URL (a disposable database)');
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/i.test(TEST_DB_NAME);
const ciDisposable = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || (!localDisposable && !ciDisposable)) {
  throw new Error('privateReportDefaultsMigrationLive.test.ts requires an explicitly disposable test database');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { replayInRolledBackTransaction, schemaFingerprint, schemaDrift } = require('./support/migrationReplay');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(120_000);

const MIGRATION = '206_private_report_defaults.sql';
const migrationText = fs.readFileSync(path.join(__dirname, '../migrations', MIGRATION), 'utf8');
/** Production's objects, as read back read-only from production (receipt q4-trigfn, 24 Nov). */
const PROD_TRIGGER_DEF = 'CREATE TRIGGER relayhall_private_report_default BEFORE INSERT OR UPDATE OF visibility ON public.reports FOR EACH ROW EXECUTE FUNCTION relayhall_private_report_default()';
const PROD_FUNCTION_SOURCE = " BEGIN IF NEW.visibility IS NULL OR NEW.visibility = 'default' THEN NEW.visibility := 'private'; END IF; RETURN NEW; END ";
const RUN = `prd${crypto.randomBytes(5).toString('hex')}`;

interface Q { query(text: string, params?: unknown[]): Promise<{ rows: any[] }> }

async function shape(q: Q): Promise<{ trigger: string | null; enabled: string | null; source: string | null; columnDefault: string | null }> {
  const trigger = (await q.query(
    `SELECT pg_get_triggerdef(t.oid) AS def, t.tgenabled::text AS enabled FROM pg_trigger t
      WHERE t.tgname = 'relayhall_private_report_default' AND t.tgrelid = 'public.reports'::regclass`,
  )).rows[0];
  const fn = (await q.query(`SELECT prosrc FROM pg_proc WHERE proname = 'relayhall_private_report_default'`)).rows[0];
  const column = (await q.query(
    `SELECT column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'reports' AND column_name = 'visibility'`,
  )).rows[0];
  return { trigger: trigger?.def ?? null, enabled: trigger?.enabled ?? null, source: fn?.prosrc ?? null, columnDefault: column?.column_default ?? null };
}
/** Every Report row, hashed: a data rewrite of any row changes it. */
async function rowHash(q: Q): Promise<{ rows: number; hash: string }> {
  const row = (await q.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(r::text, '|' ORDER BY r.id), '')) AS h FROM reports r`)).rows[0];
  return { rows: Number(row.n), hash: String(row.h) };
}
const PROD_SHAPE = { trigger: PROD_TRIGGER_DEF, enabled: 'O', source: PROD_FUNCTION_SOURCE, columnDefault: "'private'::text" };

let server: http.Server;
let origin: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  // Rows of each label already on the table, so "no rewrite" is measured over real data.
  for (const visibility of ['private', 'shared', 'public']) {
    await pool.query(
      `INSERT INTO reports (title, content, author, project_id, visibility, origin, status) VALUES ($1, 'migration 206 fixture', 'fixture', NULL, $2, 'api', 'active')`,
      [`${RUN} existing ${visibility}`, visibility],
    );
  }
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('206_private_report_defaults.sql', () => {
  test('the migrated database carries production\'s trigger, function and column default, and the ledger holds the file once', async () => {
    expect(await shape(pool)).toEqual(PROD_SHAPE);
    const ledger = (await pool.query(`SELECT count(*)::int AS n FROM schema_migrations WHERE name = $1`, [MIGRATION])).rows[0];
    expect(Number(ledger.n)).toBe(1);
  });

  test('a NEW Report with no Project is stored private: no visibility, `default`, and POST /reports; shared and public are kept', async () => {
    const stored = async (visibility: string | null): Promise<string> => String((await pool.query(
      visibility === null
        ? `INSERT INTO reports (title, content, author, origin, status) VALUES ($1, 'migration 206 fixture', 'fixture', 'api', 'active') RETURNING visibility`
        : `INSERT INTO reports (title, content, author, visibility, origin, status) VALUES ($1, 'migration 206 fixture', 'fixture', $2, 'api', 'active') RETURNING visibility`,
      visibility === null ? [`${RUN} new none`] : [`${RUN} new ${visibility}`, visibility],
    )).rows[0].visibility);
    expect({ omitted: await stored(null), default: await stored('default'), shared: await stored('shared'), public: await stored('public') })
      .toEqual({ omitted: 'private', default: 'private', shared: 'shared', public: 'public' });
    // An UPDATE back to `default` is stored private too; the trigger touches nothing else.
    const id = String((await pool.query(
      `INSERT INTO reports (title, content, author, visibility, origin, status) VALUES ($1, 'migration 206 fixture', 'fixture', 'shared', 'api', 'active') RETURNING id`,
      [`${RUN} updated`],
    )).rows[0].id);
    expect(String((await pool.query(`UPDATE reports SET visibility = 'default' WHERE id = $1 RETURNING visibility`, [id])).rows[0].visibility)).toBe('private');
    // Through the product: the Report route writes `default` when no label is sent.
    const owner = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
      [`prd-owner-${RUN}`],
    )).rows[0].id);
    const cookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: owner })).token}`;
    const res = await fetch(`${origin}/reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: `${RUN} via route`, content: 'migration 206 fixture' }),
    });
    const body: any = await res.json();
    expect(res.status).toBe(201);
    const reportId = String(body?.report?.id ?? body?.id);
    expect(String((await pool.query(`SELECT visibility, project_id FROM reports WHERE id = $1`, [reportId])).rows[0].visibility)).toBe('private');
  });

  test('production shape (the objects exist): the file is a no-op, the schema and every row unchanged, and a second pass changes nothing', async () => {
    await replayInRolledBackTransaction(pool, `${MIGRATION} on the production shape`, async (client: Q) => {
      const before = await schemaFingerprint(client);
      const rowsBefore = await rowHash(client);
      await client.query(migrationText);
      const afterFirst = await schemaFingerprint(client);
      expect(schemaDrift(before, afterFirst)).toEqual({ removed: [], added: [] });
      await client.query(migrationText);
      expect(schemaDrift(afterFirst, await schemaFingerprint(client))).toEqual({ removed: [], added: [] });
      expect(await rowHash(client)).toEqual(rowsBefore);
      expect(await shape(client)).toEqual(PROD_SHAPE);
    });
  });

  test('development / fresh shape (no trigger, no function, default `default`): the file creates production\'s objects, rewrites no row, and a second pass changes nothing', async () => {
    await replayInRolledBackTransaction(pool, `${MIGRATION} on the development shape`, async (client: Q) => {
      await client.query(`DROP TRIGGER IF EXISTS relayhall_private_report_default ON reports`);
      await client.query(`DROP FUNCTION IF EXISTS relayhall_private_report_default()`);
      await client.query(`ALTER TABLE reports ALTER COLUMN visibility SET DEFAULT 'default'`);
      // A `default` row written on that shape stays `default` until something rewrites it.
      await client.query(
        `INSERT INTO reports (title, content, author, visibility, origin, status) VALUES ($1, 'migration 206 fixture', 'fixture', 'default', 'api', 'active')`,
        [`${RUN} dev-shape default`],
      );
      expect(await shape(client)).toEqual({ trigger: null, enabled: null, source: null, columnDefault: "'default'::text" });
      const rowsBefore = await rowHash(client);
      await client.query(migrationText);
      expect(await shape(client)).toEqual(PROD_SHAPE);
      expect(await rowHash(client)).toEqual(rowsBefore);
      const defaults = (await client.query(`SELECT count(*)::int AS n FROM reports WHERE visibility = 'default' AND title = $1`, [`${RUN} dev-shape default`])).rows[0];
      expect(Number(defaults.n)).toBe(1);
      const afterFirst = await schemaFingerprint(client);
      await client.query(migrationText);
      expect(schemaDrift(afterFirst, await schemaFingerprint(client))).toEqual({ removed: [], added: [] });
      expect(await rowHash(client)).toEqual(rowsBefore);
    });
  });

  test('the file writes no data: no UPDATE, DELETE, INSERT or TRUNCATE outside its function body', () => {
    const outsideBody = migrationText.replace(/\$\$[\s\S]*?\$\$/g, ' ').replace(/--[^\n]*/g, ' ');
    const statements = outsideBody.split(';').map((statement) => statement.trim().replace(/\s+/g, ' ')).filter(Boolean);
    expect(statements.filter((statement) => /^(UPDATE|DELETE|INSERT|TRUNCATE|COPY|MERGE)\b/i.test(statement))).toEqual([]);
    // Exactly four statements: the function, the trigger dropped and made again, the default.
    expect(statements.map((statement) => statement.split(' ').slice(0, 3).join(' '))).toEqual([
      'CREATE OR REPLACE', 'DROP TRIGGER IF', 'CREATE TRIGGER relayhall_private_report_default', 'ALTER TABLE reports',
    ]);
    expect(outsideBody).toMatch(/CREATE OR REPLACE FUNCTION relayhall_private_report_default\(\)/);
    expect(outsideBody).toMatch(/DROP TRIGGER IF EXISTS relayhall_private_report_default ON reports;/);
    expect(outsideBody).toMatch(/ALTER TABLE reports ALTER COLUMN visibility SET DEFAULT 'private';/);
  });
});
