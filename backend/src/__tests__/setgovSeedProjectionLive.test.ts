/**
 * setgovSeedProjectionLive.test.ts — SETGOV 6cd12685 / E1158 executable proof
 * against real PostgreSQL 16.
 *
 * Replaces the evadable F2 SQL text-containment claim (`71108f97` IS FALSE
 * evasion in `accessSurfaces.test.ts`) with executed PostgreSQL projection
 * measurements delegated to the pure oracle in
 * `scripts/setgov-seed-projection-oracle.mjs`:
 *
 *   [P0-fresh] Clean ephemeral DB migrated from `database/init.sql` through
 *              all current repo migrations (`216+`), verifying the executed
 *              `access_surfaces`, `access_bundles`, `access_bundle_members`,
 *              `access_profiles`, `access_profile_versions`,
 *              `access_profile_rules`, `access_profile_assignments`, and
 *              `grants` rows match the ratified `70af4d82` §1.1 contract.
 *   [P0b]      Live `accessSurfaceService.surfaceLevel` + `armDecision` in a
 *              rolled-back transaction on `RELAYHALL_TEST_DB_URL`.
 *   [R1]       `71108f97` `IS FALSE` mutation in `109_access_surfaces.sql`
 *              executed on ephemeral PG16 (members clean) -> RED.
 *   [R2]       Bundled withheld surface `#15` in `109_access_surfaces.sql`
 *              executed on ephemeral PG16 -> RED.
 *   [R3a..R4]  Rolled-back post-109 republished v2 (`#15`), wildcard surface
 *              `grants`, `all-of-type` surface rule, and empty catalogue -> RED.
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import {
  listMigrationFiles,
  migrationCompatibilityPrefix,
  readBaselineManifest,
  readRetiredManifest,
} from '../db/migrate';
import { accessSurfaceService } from '../services/AccessSurfaceService';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

jest.setTimeout(120000);

const REPO_ROOT = path.resolve(__dirname, '../../..');
const BACKEND_DIR = path.join(REPO_ROOT, 'backend');
const MIGRATIONS_DIR = path.join(BACKEND_DIR, 'src', 'migrations');
const INIT_SQL_PATH = path.join(REPO_ROOT, 'database', 'init.sql');
const ORACLE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'setgov-seed-projection-oracle.mjs');

const DB_URL = process.env.RELAYHALL_TEST_DB_URL;
const RUN_LIVE = requireLiveDatabase('setgovSeedProjectionLive', DB_URL);
const describeLive = RUN_LIVE ? describe : describe.skip;

interface ProjectionVerdict {
  ok: boolean;
  problems: string[];
  reason: string;
}

function evaluateProjection(state: Record<string, unknown>, options: Record<string, unknown> = {}): ProjectionVerdict {
  const stdout = execFileSync(process.execPath, [ORACLE_SCRIPT, '--check-stdin'], {
    input: JSON.stringify({ state, options }),
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return JSON.parse(stdout) as ProjectionVerdict;
}

async function queryProjectionState(queryable: Pick<Client, 'query'>): Promise<Record<string, unknown>> {
  const surfacesRes = await queryable.query(
    `SELECT id::text AS id, key, label, governance, origin, menu_path, retired_at
       FROM access_surfaces
      ORDER BY key`,
  );
  const bundlesRes = await queryable.query(
    `SELECT id::text AS id, key, label, predefined,
            use_profile_id::text AS use_profile_id,
            configure_profile_id::text AS configure_profile_id
       FROM access_bundles
      ORDER BY key`,
  );
  const membersRes = await queryable.query(
    `SELECT b.key AS bundle_key, s.key AS surface_key
       FROM access_bundle_members m
       JOIN access_bundles b ON b.id = m.bundle_id
       JOIN access_surfaces s ON s.id = m.surface_id
      ORDER BY b.key, s.key`,
  );
  const profileRulesRes = await queryable.query(
    `SELECT p.id::text AS profile_id, p.name AS profile_name,
            p.published_version_id::text AS published_version_id,
            v.id::text AS version_id,
            (p.published_version_id = v.id) AS is_published,
            r.id::text AS rule_id, r.resource_type, r.selector_form,
            COALESCE(ARRAY(SELECT x::text FROM unnest(r.selector_ids) AS x), '{}') AS selector_ids,
            r.verbs
       FROM access_profiles p
       LEFT JOIN access_profile_versions v ON v.profile_id = p.id
       LEFT JOIN access_profile_rules r ON r.version_id = v.id
      WHERE p.name LIKE 'access-bundle:%'
      ORDER BY p.name, v.version_number NULLS FIRST, r.id NULLS FIRST`,
  );
  const allSurfaceRulesRes = await queryable.query(
    `SELECT p.name AS profile_name, r.id::text AS rule_id, r.selector_form,
            COALESCE(ARRAY(SELECT x::text FROM unnest(r.selector_ids) AS x), '{}') AS selector_ids,
            r.verbs
       FROM access_profile_rules r
       JOIN access_profile_versions v ON v.id = r.version_id
       JOIN access_profiles p ON p.id = v.profile_id
      WHERE r.resource_type = 'surface'
      ORDER BY p.name, r.id`,
  );
  const assignmentsRes = await queryable.query(
    `SELECT id::text AS id, profile_id::text AS profile_id, assignee_type, assignee_id::text AS assignee_id
       FROM access_profile_assignments`,
  );
  const surfaceGrantsRes = await queryable.query(
    `SELECT id::text AS id, grantee_type, grantee_id::text AS grantee_id,
            resource_id::text AS resource_id, verb
       FROM grants
      WHERE resource_type = 'surface'`,
  );

  return {
    surfaceRows: surfacesRes.rows,
    bundleRows: bundlesRes.rows,
    memberRows: membersRes.rows,
    profileRuleRows: profileRulesRes.rows,
    allSurfaceProfileRules: allSurfaceRulesRes.rows,
    assignmentRows: assignmentsRes.rows,
    surfaceGrantRows: surfaceGrantsRes.rows,
  };
}

function urlForDb(baseUrl: string, dbName: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

async function withDisposableDb<T>(tag: string, fn: (db: Client) => Promise<T>): Promise<T> {
  if (!DB_URL) throw new Error('RELAYHALL_TEST_DB_URL is required');
  const tempDbName = `setgov_6cd12685_${tag}_${process.pid}_${randomBytes(3).toString('hex')}`;
  const admin = new Client({ connectionString: urlForDb(DB_URL, 'postgres') });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${tempDbName}"`);
  await admin.end();

  const db = new Client({ connectionString: urlForDb(DB_URL, tempDbName) });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end().catch(() => undefined);
    const cleaner = new Client({ connectionString: urlForDb(DB_URL, 'postgres') });
    await cleaner.connect();
    await cleaner.query(`DROP DATABASE IF EXISTS "${tempDbName}" WITH (FORCE)`);
    await cleaner.end();
  }
}

async function migrateEphemeralDb(
  db: Client,
  options: { upTo?: string; override109Sql?: string } = {},
): Promise<number> {
  await db.query(readFileSync(INIT_SQL_PATH, 'utf8'));
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL UNIQUE,
      executed_at TIMESTAMP DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS schema_migrations_name_key ON schema_migrations (name);
  `);
  const baseline = new Set(readBaselineManifest());
  const retired = new Set(readRetiredManifest());
  const files = listMigrationFiles().filter((f) => !options.upTo || f <= options.upTo);
  let executed = 0;

  for (const file of files) {
    if (baseline.has(file) || retired.has(file)) {
      await db.query('INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [file]);
      continue;
    }
    const rawSql = file === '109_access_surfaces.sql' && options.override109Sql
      ? options.override109Sql
      : readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const prefix = migrationCompatibilityPrefix(file);
    await db.query(prefix ? `${prefix}\n${rawSql}` : rawSql);
    await db.query('INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [file]);
    executed += 1;
  }
  return executed;
}

describeLive('SETGOV 6cd12685: executed seeded projection against PostgreSQL 16', () => {
  it('[P0-fresh] full repo migrations on clean PG16 match the ratified projection contract', async () => {
    await withDisposableDb('p0_fresh', async (db) => {
      const executed = await migrateEphemeralDb(db);
      expect(executed).toBeGreaterThan(150);
      const state = await queryProjectionState(db);
      const verdict = evaluateProjection(state);
      expect(verdict.ok).toBe(true);
      expect(verdict.problems).toEqual([]);
      expect((state.surfaceRows as unknown[]).length).toBeGreaterThanOrEqual(14);
    });
  });

  it('[P0b] AccessSurfaceService.surfaceLevel and armDecision agree on the live PG16 projection', async () => {
    const client = new Client({ connectionString: DB_URL });
    await client.connect();
    try {
      await client.query('BEGIN');
      try {
        const pRes = await client.query<{ id: string }>(
          `INSERT INTO principals (kind, handle, display_name, role, status)
           VALUES ('human', 'setgov-6cd12685-p0b', 'SETGOV 6cd12685 P0b', 'viewer', 'active')
           RETURNING id::text AS id`,
        );
        const pid = pRes.rows[0].id;
        const adminConf = await client.query<{ id: string }>(
          `SELECT id::text AS id FROM access_profiles WHERE name = 'access-bundle:administrative:configure'`,
        );
        expect(adminConf.rows).toHaveLength(1);
        await client.query(
          `INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id)
           VALUES ($1, 'principal', $2)`,
          [adminConf.rows[0].id, pid],
        );

        const surfaces = await accessSurfaceService.listSurfaces(client);
        const webhooks = surfaces.find((s) => s.key === 'settings.webhooks');
        const grants = surfaces.find((s) => s.key === 'settings.access-grants');
        expect(webhooks).toBeDefined();
        expect(grants).toBeDefined();

        const webhooksLevel = await accessSurfaceService.surfaceLevel(pid, webhooks!.id, client);
        const grantsDecision = await accessSurfaceService.armDecision(
          { principalId: pid, authMethod: 'dashboard_jwt' },
          grants!,
          'write',
          client,
        );
        expect(webhooksLevel).toBe('configure');
        expect(grantsDecision.admitted).toBe(false);
        expect(grantsDecision.refusal).toBe('AUTHORITY_MUTATION_SURFACE');
      } finally {
        await client.query('ROLLBACK');
      }
    } finally {
      await client.end();
    }
  });

  it('[R1] 71108f97 IS FALSE evasion in migration 109 is caught on executed PG16 (members intact)', async () => {
    const migration109 = readFileSync(path.join(MIGRATIONS_DIR, '109_access_surfaces.sql'), 'utf8');
    const anchor = "       AND s.key IN ('settings.appearance', 'settings.webhooks',\n"
      + "                     'settings.model-catalogue', 'settings.connector-owner-plane')";
    expect(migration109).toContain(anchor);
    const mutated109 = migration109.replace(anchor, `${anchor} IS FALSE`);

    await withDisposableDb('r1_isfalse', async (db) => {
      await migrateEphemeralDb(db, { upTo: '109_access_surfaces.sql', override109Sql: mutated109 });
      const verdict = evaluateProjection(await queryProjectionState(db));
      expect(verdict.ok).toBe(false);
      expect(verdict.reason).toContain('settings.access-grants');
      expect(verdict.reason).toContain('settings.identities');
      expect(verdict.reason).toContain('settings.access-profiles-groups');
      expect(verdict.reason).toContain('access_profile_rules.selector_ids');
    });
  });

  it('[R2] withheld surface bundled into administrative in migration 109 is caught on PG16', async () => {
    const migration109 = readFileSync(path.join(MIGRATIONS_DIR, '109_access_surfaces.sql'), 'utf8');
    const projAnchor = "       AND s.key IN ('settings.appearance', 'settings.webhooks',\n"
      + "                     'settings.model-catalogue', 'settings.connector-owner-plane')";
    const memberAnchor = "WHERE s.key IN ('settings.appearance', 'settings.webhooks',\n"
      + "                         'settings.model-catalogue', 'settings.connector-owner-plane');";
    expect(migration109).toContain(projAnchor);
    expect(migration109).toContain(memberAnchor);
    const mutated109 = migration109
      .replace(projAnchor, `${projAnchor.slice(0, -1)}, 'settings.access-grants')`)
      .replace(
        memberAnchor,
        "WHERE s.key IN ('settings.access-grants', 'settings.appearance', 'settings.webhooks',\n"
          + "                         'settings.model-catalogue', 'settings.connector-owner-plane');",
      );

    await withDisposableDb('r2_bundled', async (db) => {
      await migrateEphemeralDb(db, { upTo: '109_access_surfaces.sql', override109Sql: mutated109 });
      const verdict = evaluateProjection(await queryProjectionState(db));
      expect(verdict.ok).toBe(false);
      expect(verdict.reason).toContain('access_bundle_members');
      expect(verdict.reason).toContain('settings.access-grants');
    });
  });

  it('[R3a-R4] republished v2, all-of-type rule, wildcard surface grant, and vacuity fail closed in rolled-back txs', async () => {
    const client = new Client({ connectionString: DB_URL });
    await client.connect();
    try {
      // [R3a] Republished v2 adding #15
      await client.query('BEGIN');
      try {
        const prof = await client.query<{ id: string }>(
          `SELECT id FROM access_profiles WHERE name = 'access-bundle:administrative:configure'`,
        );
        const v2 = await client.query<{ id: string }>(
          `INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 2) RETURNING id`,
          [prof.rows[0].id],
        );
        await client.query(
          `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
           SELECT $1, 'surface', 'exact', array_agg(id ORDER BY key), ARRAY['read', 'write']
             FROM access_surfaces
            WHERE key IN ('settings.access-grants', 'settings.appearance', 'settings.webhooks',
                          'settings.model-catalogue', 'settings.connector-owner-plane')`,
          [v2.rows[0].id],
        );
        await client.query(`UPDATE access_profiles SET published_version_id = $1 WHERE id = $2`, [
          v2.rows[0].id,
          prof.rows[0].id,
        ]);
        const r3a = evaluateProjection(await queryProjectionState(client), { allowAssignments: true });
        expect(r3a.ok).toBe(false);
        expect(r3a.reason).toContain('settings.access-grants');
      } finally {
        await client.query('ROLLBACK');
      }

      // [R3c] Separate profile with all-of-type surface rule
      await client.query('BEGIN');
      try {
        const pRes = await client.query<{ id: string }>(
          `INSERT INTO access_profiles (name, description) VALUES ('setgov-6cd12685-r3c', 'R3c') RETURNING id`,
        );
        const vRes = await client.query<{ id: string }>(
          `INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id`,
          [pRes.rows[0].id],
        );
        await client.query(
          `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
           VALUES ($1, 'surface', 'all-of-type', '{}', ARRAY['read', 'write'])`,
          [vRes.rows[0].id],
        );
        const r3c = evaluateProjection(await queryProjectionState(client), { allowAssignments: true });
        expect(r3c.ok).toBe(false);
        expect(r3c.reason).toContain('all-of-type');
      } finally {
        await client.query('ROLLBACK');
      }

      // [R3b] Direct wildcard surface grant
      await client.query('BEGIN');
      try {
        const pRes = await client.query<{ id: string }>(
          `INSERT INTO principals (kind, handle, display_name, role, status)
           VALUES ('human', 'setgov-6cd12685-r3b', 'SETGOV 6cd12685 R3b', 'viewer', 'active')
           RETURNING id::text AS id`,
        );
        await client.query(
          `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
           VALUES ('principal', $1, 'surface', NULL, 'write')`,
          [pRes.rows[0].id],
        );
        const r3b = evaluateProjection(await queryProjectionState(client), { allowAssignments: true });
        expect(r3b.ok).toBe(false);
        expect(r3b.reason).toContain('grants');
      } finally {
        await client.query('ROLLBACK');
      }

      // [R4] Vacuous truncated catalogue
      await client.query('BEGIN');
      try {
        await client.query('DELETE FROM access_bundle_members');
        await client.query('DELETE FROM access_surfaces');
        const r4 = evaluateProjection(await queryProjectionState(client), { allowAssignments: true });
        expect(r4.ok).toBe(false);
        expect(r4.reason).toContain('vacuous pass refused');
      } finally {
        await client.query('ROLLBACK');
      }
    } finally {
      await client.end();
    }
  });
});
