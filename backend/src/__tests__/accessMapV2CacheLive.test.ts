/**
 * AM2-2 · Cache (E1325 / E1268) Live PG16 Verification.
 *
 * Proves against live PostgreSQL + migration 221_access_map_authority_epoch.sql + production router:
 *   1. Migration 221 idempotency + trigger census: every listed authority/visibility/ownership/link
 *      table statement-trigger bumps `authority_epoch`; `principals.last_seen_at` and object creation/archive
 *      do NOT bump `authority_epoch`; `authority_epoch` never leaves the server.
 *   2. Per-viewer LRU isolation (never shared across viewers/scopes) + ETag = sha256 of admitted body
 *      (`If-None-Match` -> 304; authority bump -> new epoch, 200 with updated ETag).
 *   3. Point re-confirmation on EVERY cache hit (V-121 B3):
 *      - Archiving a cached Task does NOT bump epoch; `categories` serves bounded stale count (`evaluatedAt`
 *        preserved as "as of"), while archived seed returns 404 and `neighbours` drops the stale entry and
 *        recomputes fresh without the archived row.
 *      - Bypassing a trigger (simulating missed invalidation when a grant is deleted) NEVER serves the lost
 *        row from cache — re-confirmation detects disagreement, drops the cache entry, and answers fresh.
 *        (Kills named mutant: serve a cached row without the re-confirmation.)
 *   4. AccessMapLruCache unit bounds (maxEntries LRU eviction + 5m TTL expiration).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import type { AddressInfo } from 'net';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('accessMapV2CacheLive requires RELAYHALL_TEST_DB_URL.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = parsed.pathname.replace(/^\//, '');
const FORBIDDEN_DATABASES = ['relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'relayhall'];
if (FORBIDDEN_DATABASES.includes(TEST_DB_NAME)) {
  throw new Error(`Refusing deployment database ${TEST_DB_NAME}`);
}

process.env.DB_HOST = parsed.hostname;
process.env.DB_PORT = parsed.port || '5432';
process.env.DB_NAME = TEST_DB_NAME;
process.env.DB_USER = decodeURIComponent(parsed.username);
process.env.DB_PASSWORD = decodeURIComponent(parsed.password);
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'am22-live-suite-secret-0123456789abcdef';
process.env.RELAYHALL_SESSIONS = 'on';

const express = require('express');
const { pool } = require('../db/connection');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const accessMapRoutes = require('../routes/accessMap').default;
const { apiErrorHandler } = require('../utils/apiErrors');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { accessMapService } = require('../services/AccessMapService');
const { AccessMapLruCache } = require('../services/AccessMapCache');

jest.setTimeout(180_000);

const makeId = (): string => crypto.randomUUID();
const tag = (): string => crypto.randomBytes(4).toString('hex');
const RUN = tag();
const PREFIX = `am22_${RUN}_`;

let server: http.Server;
let baseUrl = '';

const ids = {
  rootAdmin: makeId(),
  alice: makeId(),
  bob: makeId(),
  aliceConn: makeId(),
  gCache: makeId(),
  projCache: makeId(),
  taskOne: makeId(),
  taskTwo: makeId(),
  taskRevoke: makeId(),
  grantRevoke: makeId(),
};

let rootCookie = '';
let aliceCookie = '';
let bobCookie = '';
let aliceBearer = '';

async function httpGet(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any; raw: string; headers: Headers }> {
  const res = await fetch(url, { headers });
  const raw = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(raw);
  } catch {
    body = null;
  }
  return { status: res.status, body, raw, headers: res.headers };
}

async function currentEpoch(): Promise<bigint> {
  const res = await pool.query(
    `SELECT ((SELECT epoch FROM public.authority_epoch WHERE id = TRUE)
            + (SELECT COUNT(*) FROM public.authority_epoch_ticks))::text AS epoch`,
  );
  return BigInt(res.rows[0].epoch);
}

beforeAll(async () => {
  // Drop any pre-installed trg_am_epoch_* triggers (e.g. from npm run migrate) before replaying 221
  // twice so migration 221 is tested cleanly and omitted trigger mutations cannot survive on stale triggers.
  await pool.query(`
    DO $$
    DECLARE r RECORD;
    BEGIN
      FOR r IN
        SELECT tgname, tgrelid::regclass AS tbl
          FROM pg_trigger
         WHERE tgname LIKE 'trg_am_epoch_%' AND NOT tgisinternal
      LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS %I ON %s', r.tgname, r.tbl);
      END LOOP;
    END $$;
  `);
  // Replay migration 221 twice to prove idempotency
  const migSql = fs.readFileSync(path.resolve(__dirname, '../migrations/221_access_map_authority_epoch.sql'), 'utf8');
  await pool.query(migSql);
  await pool.query(migSql);

  for (const [id, handle, role] of [
    [ids.rootAdmin, `${PREFIX}root`, 'admin'],
    [ids.alice, `${PREFIX}alice`, 'user'],
    [ids.bob, `${PREFIX}bob`, 'user'],
  ] as const) {
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, role, legacy_identity)
       VALUES ($1, 'human', $2, $2, 'active', $3, FALSE)`,
      [id, handle, role],
    );
  }

  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, purpose, own_expression, legacy_identity)
     VALUES ($1, 'service', $2, $2, 'active', $3, 'am22 test', $4::jsonb, FALSE)`,
    [ids.aliceConn, `${PREFIX}alice_conn`, ids.alice, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const minted = await principalService.issueCredential(
    { principalId: ids.aliceConn, label: `${PREFIX}k`, scopes: ['principals:read', 'tasks:read', 'projects:read'], transport: 'any' },
    { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
  );
  aliceBearer = `Bearer ${minted.fullKey}`;

  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
     VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
    [ids.gCache, `group:${PREFIX}gcache`, `${PREFIX}GCache`],
  );
  await pool.query(`INSERT INTO groups (id, name) VALUES ($1, $2)`, [ids.gCache, `${PREFIX}GCache`]);
  await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [ids.gCache, ids.alice]);

  await pool.query(
    `INSERT INTO projects (id, name, status, visibility, owner_principal_id) VALUES ($1, '${PREFIX}Proj', 'active', 'shared', $2)`,
    [ids.projCache, ids.alice],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access) VALUES
       ($1, '${PREFIX}T1', 'todo', 'shared', $4, FALSE),
       ($2, '${PREFIX}T2', 'todo', 'shared', $4, FALSE),
       ($3, '${PREFIX}TRevoke', 'todo', 'private', $4, TRUE)`,
    [ids.taskOne, ids.taskTwo, ids.taskRevoke, ids.projCache],
  );
  await pool.query(
    `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'group', $2, 'task', $3, 'read')`,
    [ids.grantRevoke, ids.gCache, ids.taskRevoke],
  );

  const app = express();
  app.use(express.json());
  app.use('/access-map', authMiddleware, sharedAuthorizationMiddleware, accessMapRoutes);
  app.use(apiErrorHandler);

  server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  rootCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.rootAdmin })).token}`;
  aliceCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.alice })).token}`;
  bobCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.bob })).token}`;
  accessMapService.clearCacheForTests();
});

afterAll(async () => {
  try {
    await pool.query(`DELETE FROM grants WHERE id = $1`, [ids.grantRevoke]).catch(() => {});
    await pool.query(`DELETE FROM tasks WHERE project_id = $1`, [ids.projCache]).catch(() => {});
    await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.projCache]).catch(() => {});
    await pool.query(`DELETE FROM group_members WHERE group_id = $1`, [ids.gCache]).catch(() => {});
    await pool.query(`DELETE FROM groups WHERE id = $1`, [ids.gCache]).catch(() => {});
    await pool.query(`DELETE FROM auth_sessions WHERE principal_id = ANY($1::uuid[])`, [[ids.rootAdmin, ids.alice, ids.bob]]).catch(() => {});
    await pool.query(`DELETE FROM principal_credentials WHERE principal_id IN (SELECT id FROM principals WHERE handle LIKE '${PREFIX}%')`).catch(() => {});
  } finally {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  }
});

describe('AM2-2 Cache (authority_epoch triggers, LRU isolation, ETag, and hit re-confirmation)', () => {
  it('Migration 221 trigger census: every authority/role/membership/audience/owner mutation bumps authority_epoch, while last_seen_at and object creation/archive do NOT', async () => {
    // 1. Expected full trigger tables exist on authority_epoch
    const trgRes = await pool.query(
      `SELECT event_object_table::text AS tbl
         FROM information_schema.triggers
        WHERE trigger_name LIKE 'trg_am_epoch_%'`,
    );
    const tbls = new Set(trgRes.rows.map((r: any) => String(r.tbl)));
    for (const expectedTbl of [
      'grants', 'group_members', 'group_stewards', 'object_role_grants',
      'access_profile_assignments', 'access_profiles', 'access_profile_versions', 'access_profile_rules',
      'principal_credentials', 'warrants', 'warrant_anchors',
      'tool_area_audiences', 'tool_area_audience_members',
      'connector_tool_settings', 'connector_tool_shares',
      'access_vehicle_links', 'task_references', 'project_skills',
      'group_knowledge_writers', 'account_home_groups',
      'directory_group_references', 'account_directory_group_references', 'identity_providers',
      'knowledge_compartment_grants', 'knowledge_public_group_writers',
      'knowledge_shared_writers', 'knowledge_source_registrations',
      'principals', 'projects', 'phases', 'tasks', 'reports', 'skills', 'blueprints', 'personalities', 'services',
    ]) {
      expect(tbls.has(expectedTbl)).toBe(true);
    }

    // 2. Non-authority updates (last_seen_at, task creation, task archive) MUST NOT bump epoch
    const e0 = await currentEpoch();
    await pool.query(`UPDATE principals SET last_seen_at = NOW() WHERE id = $1`, [ids.alice]);
    const tempTask = makeId();
    await pool.query(`INSERT INTO tasks (id, title, status, visibility) VALUES ($1, '${PREFIX}Tmp', 'todo', 'private')`, [tempTask]);
    await pool.query(`UPDATE tasks SET status = 'archived' WHERE id = $1`, [tempTask]);
    expect(await currentEpoch()).toBe(e0);
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [tempTask]);

    // 3. Representative live writes on triggers bump authority_epoch
    const extraGrant = makeId();
    await pool.query(`INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'principal', $2, 'task', $3, 'read')`, [extraGrant, ids.bob, ids.taskOne]);
    const e1 = await currentEpoch();
    expect(e1 > e0).toBe(true);
    await pool.query(`DELETE FROM grants WHERE id = $1`, [extraGrant]);
    const e2 = await currentEpoch();
    expect(e2 > e1).toBe(true);

    // tasks role column update bumps epoch
    await pool.query(`UPDATE tasks SET owner_principal_id = $1 WHERE id = $2`, [ids.bob, ids.taskOne]);
    const e3 = await currentEpoch();
    expect(e3 > e2).toBe(true);
    await pool.query(`UPDATE tasks SET owner_principal_id = NULL WHERE id = $1`, [ids.taskOne]);

    // tool_area_audiences update bumps epoch
    const e4 = await currentEpoch();
    await pool.query(`UPDATE tool_area_audiences SET audience_mode = 'everyone' WHERE area = 'knowledge'`);
    expect(await currentEpoch() > e4).toBe(true);
  });

  it('Per-viewer LRU cache + ETag 304 revalidation + authority_epoch invalidation (counter never leaves server)', async () => {
    accessMapService.clearCacheForTests();

    const r1 = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projCache}`, { cookie: aliceCookie });
    expect(r1.status).toBe(200);
    const etag1 = r1.headers.get('etag');
    expect(etag1).toBeTruthy();
    expect(r1.raw).not.toContain('authority_epoch');
    expect(r1.headers.get('x-authority-epoch')).toBeNull();

    // Bumping epoch directly without altering admitted content invalidates server cache (new evaluatedAt) yet keeps ETag identical (epoch is never in ETag)
    await pool.query(`UPDATE authority_epoch SET epoch = epoch + 99991 WHERE id = TRUE`);
    const rRecompute = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projCache}`, { cookie: aliceCookie });
    expect(rRecompute.status).toBe(200);
    expect(rRecompute.headers.get('etag')).toBe(etag1);

    // Hit returns identical evaluatedAt + identical ETag; If-None-Match -> 304
    const r2 = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projCache}`, { cookie: aliceCookie });
    expect(r2.status).toBe(200);
    expect(r2.body.evaluatedAt).toBe(rRecompute.body.evaluatedAt);
    expect(r2.headers.get('etag')).toBe(etag1);

    const r304 = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projCache}`, { cookie: aliceCookie, 'if-none-match': etag1! });
    expect(r304.status).toBe(304);
    expect(r304.raw).toBe('');

    // Viewer isolation: bob and aliceBearer must NOT reuse aliceCookie's cached projection
    const rBob = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projCache}`, { cookie: bobCookie });
    expect(rBob.status).toBe(200);
    expect(rBob.body.categories.find((c: any) => c.edgeKind === 'owns')?.count).toBe(1);
    const rBearer = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projCache}`, { authorization: aliceBearer });
    expect(rBearer.status).toBe(200);
    // aliceBearer is a connector (`directory` projection on projCache, misses alice's cookie entry)
    expect(rBearer.headers.get('etag')).toBeTruthy();

    // Authority change bumps epoch -> invalidates cache -> fresh evaluatedAt + updated body + new ETag (If-None-Match old -> 200)
    const gId = makeId();
    await pool.query(`INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'principal', $2, 'task', $3, 'read')`, [gId, ids.bob, ids.taskRevoke]);
    try {
      const rBob2 = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projCache}`, { cookie: bobCookie });
      expect(rBob2.status).toBe(200);
      expect(rBob2.body.categories.find((c: any) => c.edgeKind === 'contains')?.count).toBe(3);
      expect(rBob2.headers.get('etag')).not.toBe(rBob.headers.get('etag'));
      const rNo304 = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projCache}`, { cookie: bobCookie, 'if-none-match': rBob.headers.get('etag')! });
      expect(rNo304.status).toBe(200);
    } finally {
      await pool.query(`DELETE FROM grants WHERE id = $1`, [gId]);
    }
  });

  it('Hit re-confirmation (V-121 B3): stale archived row drops neighbours cache entry & recomputes fresh; trigger bypass revocation never leaks cached row', async () => {
    accessMapService.clearCacheForTests();

    // Part A: Object archive does NOT bump epoch. Warm categories + neighbours on projCache, then archive taskTwo.
    const catWarm = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projCache}`, { cookie: rootCookie });
    const nbrWarm = await httpGet(`${baseUrl}/access-map/neighbours?node=project:${ids.projCache}&edges=contains`, { cookie: rootCookie });
    expect(catWarm.body.categories.find((c: any) => c.edgeKind === 'contains')?.count).toBe(3);
    expect((nbrWarm.body.edges as any[]).some((e) => e.to === `task:${ids.taskTwo}`)).toBe(true);
    const epBeforeArchive = await currentEpoch();

    await pool.query(`UPDATE tasks SET status = 'archived' WHERE id = $1`, [ids.taskTwo]);
    try {
      expect(await currentEpoch()).toBe(epBeforeArchive);

      // Categories count may lag up to TTL ("as of" preserved timestamp), while direct seed on archived taskTwo -> 404!
      const catLag = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projCache}`, { cookie: rootCookie });
      expect(catLag.body.evaluatedAt).toBe(catWarm.body.evaluatedAt);
      expect(catLag.body.categories.find((c: any) => c.edgeKind === 'contains')?.count).toBe(3);
      expect((await httpGet(`${baseUrl}/access-map/categories?node=task:${ids.taskTwo}`, { cookie: rootCookie })).status).toBe(404);

      // Neighbours re-confirmation catches archived taskTwo, drops cache entry, and returns fresh without taskTwo!
      const nbrAfter = await httpGet(`${baseUrl}/access-map/neighbours?node=project:${ids.projCache}&edges=contains`, { cookie: rootCookie });
      expect(nbrAfter.status).toBe(200);
      expect((nbrAfter.body.edges as any[]).some((e) => e.to === `task:${ids.taskTwo}`)).toBe(false);
      expect(nbrAfter.headers.get('etag')).not.toBe(nbrWarm.headers.get('etag'));
    } finally {
      await pool.query(`UPDATE tasks SET status = 'todo' WHERE id = $1`, [ids.taskTwo]);
    }

    // Part B (Named Mutant target): bypass grants trigger to simulate missed invalidation on grant revocation!
    // Warm gCache neighbours for aliceCookie -> sees grantRevoke + taskRevoke.
    accessMapService.clearCacheForTests();
    const gWarm = await httpGet(`${baseUrl}/access-map/neighbours?node=group:${ids.gCache}&edges=holds-grant`, { cookie: aliceCookie });
    expect(gWarm.status).toBe(200);
    expect((gWarm.body.nodes as any[]).some((n) => n.id === `grant:${ids.grantRevoke}`)).toBe(true);
    const epBeforeBypass = await currentEpoch();

    await pool.query(`ALTER TABLE grants DISABLE TRIGGER trg_am_epoch_grants`);
    await pool.query(`DELETE FROM grants WHERE id = $1`, [ids.grantRevoke]);
    await pool.query(`ALTER TABLE grants ENABLE TRIGGER trg_am_epoch_grants`);
    try {
      expect(await currentEpoch()).toBe(epBeforeBypass);
      // Even though epoch did NOT bump, confirmCachedNeighboursHit re-confirms grant + taskRevoke, drops entry, and returns empty!
      const gAfter = await httpGet(`${baseUrl}/access-map/neighbours?node=group:${ids.gCache}&edges=holds-grant`, { cookie: aliceCookie });
      expect(gAfter.status).toBe(200);
      expect(gAfter.body.edges).toEqual([]);
      expect((gAfter.body.nodes as any[]).some((n) => n.id === `grant:${ids.grantRevoke}`)).toBe(false);
    } finally {
      await pool.query(
        `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'group', $2, 'task', $3, 'read') ON CONFLICT DO NOTHING`,
        [ids.grantRevoke, ids.gCache, ids.taskRevoke],
      );
    }
  });

  it('AccessMapLruCache unit bounds: enforces maxEntries LRU eviction and 5-minute TTL', () => {
    const cache = new AccessMapLruCache(2, 5 * 60 * 1000);
    cache.set('k1', 1, 1000);
    cache.set('k2', 2, 1000);
    // Touch k1 -> k2 becomes LRU
    expect(cache.get('k1', 2000)).toBe(1);
    cache.set('k3', 3, 2000);
    expect(cache.get('k2', 2000)).toBeUndefined();
    expect(cache.get('k1', 2000)).toBe(1);
    // Past 5-minute TTL -> expires
    expect(cache.get('k1', 1000 + 5 * 60 * 1000 + 1)).toBeUndefined();
  });

  it('Concurrent open transactions touching triggered tables never block each other and tick atomically on commit', async () => {
    const grantOpen = makeId();
    const grantOther = makeId();
    const eStart = await currentEpoch();

    const clientA = await pool.connect();
    const clientB = await pool.connect();
    try {
      await clientA.query('BEGIN');
      await clientA.query(
        `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
         VALUES ($1, 'principal', $2, 'task', $3, 'read')`,
        [grantOpen, ids.alice, ids.taskOne],
      );

      // Uncommitted tx A must not leak its tick to external readers
      expect(await currentEpoch()).toBe(eStart);

      // Unrelated tx B must NOT block on tx A's authority_epoch_ticks trigger
      await clientB.query('BEGIN');
      await clientB.query(`SET LOCAL lock_timeout = '500ms'`);
      await clientB.query(`SET LOCAL statement_timeout = '2000ms'`);
      await clientB.query(
        `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
         VALUES ($1, 'principal', $2, 'task', $3, 'read')`,
        [grantOther, ids.bob, ids.taskTwo],
      );
      await clientB.query('COMMIT');

      const eAfterB = await currentEpoch();
      expect(eAfterB).toBe(eStart + 1n);

      // Now committing tx A advances epoch monotonically without out-of-order loss
      await clientA.query('COMMIT');
      const eAfterA = await currentEpoch();
      expect(eAfterA).toBe(eAfterB + 1n);
    } finally {
      await clientA.query('ROLLBACK').catch(() => {});
      await clientB.query('ROLLBACK').catch(() => {});
      clientA.release();
      clientB.release();
      await pool.query(`DELETE FROM grants WHERE id = ANY($1::uuid[])`, [[grantOpen, grantOther]]).catch(() => {});
    }
  });
});
