/**
 * E1546 Migration 2 (242_task_batch_idempotency.sql) — keyed idempotent
 * PATCH /tasks/batch (operation `task.batch.patch`, credential-scoped `return`,
 * resumable on partial failure), measured against a REAL PostgreSQL 16 database
 * through the PRODUCTION protected router, middleware, and feed_events ledger.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { replayInRolledBackTransaction, replayedChecks, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';
import { laterRedefinitions, MIGRATIONS_DIR } from './support/migrationReplayCensus';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for tasksBatchRetryLive.test.ts');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('Refusing non-disposable database target');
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
process.env.RELAYHALL_API_KEY = process.env.RELAYHALL_API_KEY || `tbr-live-${crypto.randomBytes(12).toString('hex')}`;

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { IDEMPOTENT_OPERATIONS } = require('../middleware/idempotency');

const MIGRATION_237_FILE = '237_bulk_archive_batch_id.sql';
const MIGRATION_242_FILE = '242_task_batch_idempotency.sql';
const MIGRATION_237 = fs.readFileSync(path.join(MIGRATIONS_DIR, MIGRATION_237_FILE), 'utf8');
const MIGRATION_242 = fs.readFileSync(path.join(MIGRATIONS_DIR, MIGRATION_242_FILE), 'utf8');

jest.setTimeout(180_000);

const tag = () => crypto.randomBytes(4).toString('hex');
const freshKey = () => `tbr-${crypto.randomUUID()}`;

let server: http.Server;
let origin: string;

interface Caller {
  principalId: string;
  headers: Record<string, string>;
}

async function call(who: Caller, method: string, routePath: string, body?: unknown, key?: string) {
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...who.headers,
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, headers: res.headers };
}

async function createAccount(handlePrefix: string): Promise<string> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $2, 'active', 'user') RETURNING id`,
    [`${handlePrefix}-${tag()}`, `${handlePrefix} User`],
  );
  return String(res.rows[0].id);
}

async function createConnector(accountId: string, scopes: string[]): Promise<Caller> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $2, 'active', $3, 'tbr-live connector', $4::jsonb) RETURNING id`,
    [`tbr-conn-${tag()}`, 'TBR Connector', accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(res.rows[0].id);
  const cred = await principalService.issueCredential(
    { principalId, scopes, transport: 'api', expiresAt: new Date(Date.now() + 3600_000) },
    { handle: 'tbr-live-fixture', authMethod: 'system' },
  );
  return {
    principalId,
    headers: { Authorization: `Bearer ${cred.fullKey}` },
  };
}

async function grantResource(principalId: string, resourceType: 'project' | 'task', resourceId: string, verbs: string[]) {
  for (const verb of verbs) {
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ('principal', $1, $2, $3, $4)
       ON CONFLICT DO NOTHING`,
      [principalId, resourceType, resourceId, verb],
    );
  }
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('Migration 242 CHECK constraints & replay parity', () => {
  const checkDefinitions = async (queryable: { query: (sql: string) => Promise<any> }) => (await queryable.query(`
    SELECT conname, pg_get_constraintdef(oid) AS def
      FROM pg_constraint
     WHERE conrelid = 'operation_idempotency_records'::regclass
       AND conname IN ('operation_idempotency_operation_policy', 'operation_idempotency_operation_scope')
     ORDER BY conname`)).rows;

  const probe = async (scope: string, operation: string, policy: string): Promise<string> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO operation_idempotency_records (scope, operation, idempotency_key, request_hash, state, replay_policy, expires_at)
         VALUES ($1, $2, $3, 'h', 'in_flight', $4, now() + interval '1 day')`,
        [scope, operation, `probe-${crypto.randomUUID()}`, policy],
      );
      return 'admitted';
    } catch (error: any) {
      return String(error?.constraint ?? error?.code ?? error?.message);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  };

  const fileOperations = (sql: string) => replayedChecks(sql).map((check) => ({
    conname: check.constraint,
    operations: [...check.predicate.matchAll(/'([a-z][a-z.]+)'/g)].map((m) => m[1]).filter((n) => n.includes('.')).sort(),
  }));

  it('holds task.batch.patch in both CHECKs as credential-scoped return and restates 237 cleanly', async () => {
    expect(IDEMPOTENT_OPERATIONS['task.batch.patch']).toEqual({ scope: 'credential', replay: 'return' });
    const rows = await checkDefinitions(pool);
    expect(rows.map((r: any) => r.conname)).toEqual(['operation_idempotency_operation_policy', 'operation_idempotency_operation_scope']);
    for (const r of rows) {
      expect(String(r.def)).toContain("'task.batch.patch'");
    }
    expect(await probe(`cred:${crypto.randomUUID()}`, 'task.batch.patch', 'return')).toBe('admitted');
    expect(await probe(`user:${tag()}`, 'task.batch.patch', 'return')).toBe('admitted');
    expect(await probe(`prin:${crypto.randomUUID()}`, 'task.batch.patch', 'return')).toBe('operation_idempotency_operation_scope');
    expect(await probe(`cred:${crypto.randomUUID()}`, 'task.batch.patch', 'refuse')).toBe('operation_idempotency_operation_policy');

    const before = fileOperations(MIGRATION_237);
    const after = fileOperations(MIGRATION_242);
    expect(after.map((c) => c.conname)).toEqual(['operation_idempotency_operation_policy', 'operation_idempotency_operation_scope']);
    after.forEach((check, idx) => expect(check.operations).toEqual([...before[idx].operations, 'task.batch.patch'].sort()));

    await replayInRolledBackTransaction(pool, 'the replay of migration 242', async (client: any) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, MIGRATION_242_FILE);
      await client.query(MIGRATION_242);
      const once = await checkDefinitions(client);
      await client.query(MIGRATION_242);
      expect(await checkDefinitions(client)).toEqual(once);
      const later = laterRedefinitions(MIGRATION_242_FILE)
        .filter((e) => e.objects.includes('con:operation_idempotency_operation_policy'))
        .map((e) => e.later).sort();
      expect(later).toEqual([]);
    });
    expect(MIGRATION_242.replace(/--[^\n]*/g, '')).not.toMatch(/^\s*(COMMIT|BEGIN|ROLLBACK|START\s+TRANSACTION|END)\s*;/im);
  });
});

describe('PATCH /tasks/batch keyed replay, partial resumption, and authority bounds over real PG16', () => {
  it('replays complete success identically, refuses conflicting payload with 409, and resumes partial failures preserving batchId and carried readBack', async () => {
    const ownerId = await createAccount('tbr-owner');
    const callerAccountId = await createAccount('tbr-caller');
    const conn1 = await createConnector(callerAccountId, ['tasks:read', 'tasks:write']);
    const conn2 = await createConnector(callerAccountId, ['tasks:read', 'tasks:write']);

    const projRes = await pool.query(
      `INSERT INTO projects (name, owner_principal_id, visibility) VALUES ($1, $2, 'private') RETURNING id`,
      [`tbr-proj-${tag()}`, ownerId],
    );
    const projectId = String(projRes.rows[0].id);

    const t1 = String((await pool.query(
      `INSERT INTO tasks (title, project_id, account_owner_principal_id, creator_principal_id, status, priority, visibility)
       VALUES ($1, $2, $3, $3, 'todo', 'low', 'private') RETURNING id`,
      [`tbr-t1-${tag()}`, projectId, ownerId],
    )).rows[0].id);
    const t2 = String((await pool.query(
      `INSERT INTO tasks (title, project_id, account_owner_principal_id, creator_principal_id, status, priority, visibility)
       VALUES ($1, $2, $3, $3, 'todo', 'low', 'private') RETURNING id`,
      [`tbr-t2-${tag()}`, projectId, ownerId],
    )).rows[0].id);
    const t3 = String((await pool.query(
      `INSERT INTO tasks (title, project_id, account_owner_principal_id, creator_principal_id, status, priority, visibility)
       VALUES ($1, $2, $3, $3, 'todo', 'low', 'private') RETURNING id`,
      [`tbr-t3-${tag()}`, projectId, ownerId],
    )).rows[0].id);

    // Grant callerAccountId write on t1 + read-only on t2 (t2 fails FORBIDDEN on Attempt 1)
    await grantResource(callerAccountId, 'project', projectId, ['read']);
    await grantResource(callerAccountId, 'task', t1, ['read', 'write']);
    await grantResource(callerAccountId, 'task', t2, ['read']);

    // 1. Attempt 1: partial failure (t1 succeeds, t2 FORBIDDEN) -> HTTP 200, succeeded: 1
    const key = freshKey();
    const body = { ids: [t1, t2], updates: { priority: 'high', notes: 'resumed-batch-note' } };
    const first = await call(conn1, 'PATCH', '/tasks/batch', body, key);
    expect(first.status).toBe(200);
    expect(first.json.succeeded).toBe(1);
    expect(first.json.results).toEqual([
      { id: t1, success: true },
      { id: t2, success: false, error: 'FORBIDDEN' },
    ]);
    expect(first.json.readBack).toEqual({ checked: 1, clean: true, drift: [] });
    const t1UpdatedAtAfter1 = (await pool.query(`SELECT updated_at FROM tasks WHERE id = $1`, [t1])).rows[0].updated_at;

    // Different payload on same key -> 409 IDEMPOTENCY_KEY_REUSED
    const conflict = await call(conn1, 'PATCH', '/tasks/batch', { ids: [t1, t2], updates: { priority: 'urgent' } }, key);
    expect(conflict.status).toBe(409);
    expect(conflict.json.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Grant callerAccountId write access on t2, then retry SAME key
    await grantResource(callerAccountId, 'task', t2, ['write']);

    const resumed = await call(conn1, 'PATCH', '/tasks/batch', body, key);
    expect(resumed.status).toBe(200);
    expect(resumed.headers.get('retry-resumed')).toBe('true');
    expect(resumed.json.batchId).toBe(first.json.batchId);
    expect(resumed.json.retry).toEqual({ resumed: true, carried: 1 });
    expect(resumed.json.succeeded).toBe(2);
    expect(resumed.json.results).toEqual([
      { id: t1, success: true, carried: true },
      { id: t2, success: true },
    ]);
    expect(resumed.json.readBack).toEqual({ checked: 2, clean: true, drift: [] });

    // t1 updated_at untouched (not re-written); t1 & t2 share 1 bulk_batch_id in feed_events
    const t1UpdatedAtAfter2 = (await pool.query(`SELECT updated_at FROM tasks WHERE id = $1`, [t1])).rows[0].updated_at;
    expect(new Date(t1UpdatedAtAfter2).getTime()).toBe(new Date(t1UpdatedAtAfter1).getTime());

    const events = await pool.query(
      `SELECT object_id::text AS id, name, bulk_batch_id::text AS batch_id
         FROM feed_events
        WHERE bulk_batch_id = $1 AND object_type = 'task'
        ORDER BY cursor ASC`,
      [first.json.batchId],
    );
    expect(events.rows.map((r: any) => r.id).sort()).toEqual([t1, t2].sort());
    expect(events.rows.every((r: any) => r.name === 'task.updated')).toBe(true);

    // 2. Complete answer now replays byte-for-byte under Retry-Replayed: true without touching DB
    const replayed = await call(conn1, 'PATCH', '/tasks/batch', body, key);
    expect(replayed.status).toBe(200);
    expect(replayed.headers.get('retry-replayed')).toBe('true');
    expect(replayed.json.batchId).toBe(first.json.batchId);
    const eventsAfterReplay = await pool.query(
      `SELECT COUNT(*)::int AS n FROM feed_events WHERE bulk_batch_id = $1`,
      [first.json.batchId],
    );
    expect(eventsAfterReplay.rows[0].n).toBe(2);

    // Second credential of SAME account does NOT replay conn1's key (credential-scoped)
    const crossCred = await call(conn2, 'PATCH', '/tasks/batch', body, key);
    expect(crossCred.status).toBe(200);
    expect(crossCred.headers.get('retry-replayed')).toBeNull();
    expect(crossCred.headers.get('retry-resumed')).toBeNull();
    expect(crossCred.json.batchId).not.toBe(first.json.batchId);

    // 3. Lost authority on resume: a carried Task no longer readable/writable is concealed as TASK_NOT_FOUND
    const loseKey = freshKey();
    const lose1 = await call(conn1, 'PATCH', '/tasks/batch', { ids: [t1, t3], updates: { priority: 'urgent' } }, loseKey);
    expect(lose1.status).toBe(200);
    expect(lose1.json.results).toEqual([
      { id: t1, success: true },
      { id: t3, success: false, error: 'FORBIDDEN' },
    ]);
    // Revoke t1 and projectId (and grant t3) before retry: t1 must report TASK_NOT_FOUND, never carried: true
    await pool.query(`DELETE FROM grants WHERE grantee_id = $1 AND resource_id IN ($2, $3)`, [callerAccountId, t1, projectId]);
    await grantResource(callerAccountId, 'task', t3, ['read', 'write']);
    const lose2 = await call(conn1, 'PATCH', '/tasks/batch', { ids: [t1, t3], updates: { priority: 'urgent' } }, loseKey);
    expect(lose2.status).toBe(200);
    expect(lose2.json.results).toEqual([
      { id: t1, success: false, error: 'TASK_NOT_FOUND' },
      { id: t3, success: true },
    ]);
  });
});
