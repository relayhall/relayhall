/**
 * SD-C1 (card 048b4cca): Connector selectability schema (migration 219),
 * task_role_namings 'legacy' backfill, 3-place approvals target census
 * (task.connector_selection, service.selectability_share), real PG16 decider
 * standing, and connectorSelectabilityEnforced = FALSE switch parity.
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:connector-selectability-migration`).
 */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { requireLiveDatabase } from './support/liveSuiteDatabase';
import {
  replayInRolledBackTransaction,
  replayedChecks,
  setAsideRowsOnlyLaterMigrationsAdmit,
} from './support/migrationReplay';


const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('connectorSelectabilityMigrationLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for SD-C1 live suite; it never skips');
}
const parsed = new URL(url!);
Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: decodeURIComponent(parsed.pathname.replace(/^\/+/, '')),
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || 'sd-c1-connector-selectability-live-jwt-0123456789',
  RELAYHALL_TELEMETRY_PEPPERS:
    process.env.RELAYHALL_TELEMETRY_PEPPERS || JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'test',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { changeRequestService } = require('../services/ChangeRequestService');
const {
  CHANGE_TARGET_SLICE,
  CHANGE_TARGET_TYPES,
  SD_C1_CONNECTOR_SELECTABILITY_TARGET_TYPES,
} = require('../utils/changeTargets');
const { CHANGE_TARGET_TABLE } = require('../utils/changeTargetTable');
const { CHANGE_TARGET_CLASS } = require('../utils/stepUpGrace');
const { UNRENDERED_CHANGE_TARGET_TYPES } = require('../utils/cliHandoffActs');
const { connectorSelectabilitySettingsService } = require('../services/ConnectorSelectabilitySettingsService');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(180_000);

const REPO = path.resolve(__dirname, '..', '..', '..');
const MIGRATION_PATH = path.join(REPO, 'backend', 'src', 'migrations', '219_connector_selectability.sql');
const RESERVED_PATH = path.join(REPO, 'backend', 'src', 'migrations', 'RESERVED');
const MIGRATION_SQL = fs.readFileSync(MIGRATION_PATH, 'utf8');
const RESERVED_TEXT = fs.readFileSync(RESERVED_PATH, 'utf8');
const tag = (): string => crypto.randomBytes(5).toString('hex');

interface Caller {
  id: string;
  bearer: Record<string, string>;
}

let server: http.Server;
let origin: string;

async function rest(
  who: Caller | Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
  const auth = 'bearer' in who ? (who as Caller).bearer : (who as Record<string, string>);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...auth,
  };
  if (method !== 'GET') headers['Idempotency-Key'] = `sdc1-${crypto.randomUUID()}`;
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

function parseSqlQuotedList(predicate: string): string[] {
  const matches = predicate.match(/'([^']+)'/g) || [];
  return Array.from(new Set(matches.map((m) => m.slice(1, -1)))).sort();
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

describe('SD-C1 (048b4cca): Connector selectability schema, backfill, census & switch-off parity', () => {
  test('SD-C1 migration 219 creates selectability, task_role_namings, settings and replays 3x idempotently', async () => {
    expect(RESERVED_TEXT).toMatch(/^218\s+ag-lc-l3-ee386fd2-20261202\s+ee386fd2/m);
    expect(RESERVED_TEXT).toMatch(/^219\s+ag-sd-c1-048b4cca-20261202\s+048b4cca/m);

    const applied = await pool.query(
      `SELECT name FROM schema_migrations WHERE name = '219_connector_selectability.sql'`,
    );
    expect(applied.rows).toHaveLength(1);

    const cols = await pool.query(
      `SELECT column_name, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'services'
          AND column_name IN ('selectability', 'selectability_set_by_principal_id', 'selectability_set_at')
        ORDER BY column_name`,
    );
    expect(cols.rows.map((r: any) => r.column_name)).toEqual([
      'selectability',
      'selectability_set_at',
      'selectability_set_by_principal_id',
    ]);
    expect(cols.rows[0].is_nullable).toBe('NO');
    expect(String(cols.rows[0].column_default)).toContain('personal');

    const namingsCols = await pool.query(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'task_role_namings'
        ORDER BY ordinal_position`,
    );
    expect(namingsCols.rows.map((r: any) => r.column_name)).toEqual(expect.arrayContaining([
      'target_type',
      'target_id',
      'role',
      'service_id',
      'named_by_principal_id',
      'basis',
      'approval_id',
      'named_at',
    ]));

    const idxs = await pool.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'task_role_namings' ORDER BY indexname`,
    );
    expect(idxs.rows.map((r: any) => r.indexname)).toEqual(expect.arrayContaining([
      'ix_task_role_namings_approval',
      'ix_task_role_namings_service',
      'task_role_namings_pkey',
    ]));

    await replayInRolledBackTransaction(pool, 'migration-219-3x-replay', async (client) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, '219_connector_selectability.sql');
      for (let i = 0; i < 3; i += 1) {
        await client.query(MIGRATION_SQL);
      }
      const settings = await client.query(
        'SELECT id, connector_selectability_enforced FROM connector_selectability_settings WHERE id = TRUE',
      );
      expect(settings.rows).toEqual([{ id: true, connector_selectability_enforced: false }]);
    });
  });

  test('SD-C1 services.selectability and task_role_namings CHECK constraints enforce valid modes and kinds', async () => {
    const fileChecks = replayedChecks(MIGRATION_SQL);
    const modeCheck = fileChecks.find((c) => c.table === 'services' && c.constraint === 'services_selectability_check');
    const kindCheck = fileChecks.find((c) => c.table === 'services' && c.constraint === 'services_selectability_kind_check');
    expect(modeCheck).toBeDefined();
    expect(kindCheck).toBeDefined();
    expect(kindCheck!.predicate).toMatch(/kind\s+IN\s*\(\s*'connector'\s*,\s*'gateway'\s*\)/i);

    await replayInRolledBackTransaction(pool, 'sd-c1-checks', async (client) => {
      const owner = String((await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, role)
         VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
        [`sdc1-chk-owner-${tag()}`],
      )).rows[0].id);
      const svcP = String((await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
         VALUES ('service', $1, $1, 'active', 'user', $2, 'sd-c1 test', $3::jsonb) RETURNING id`,
        [`sdc1-chk-conn-${tag()}`, owner, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
      )).rows[0].id);

      const connId = crypto.randomUUID();
      await client.query(
        `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version)
         VALUES ($1, $2, $2, 'connector', 'published', $3, 1)`,
        [connId, `sdc1-conn-${tag()}`, svcP],
      );
      const inserted = await client.query('SELECT selectability FROM services WHERE id = $1', [connId]);
      expect(inserted.rows[0].selectability).toBe('personal');

      await client.query(`UPDATE services SET selectability = 'on_approval' WHERE id = $1`, [connId]);
      await client.query(`UPDATE services SET selectability = 'shared' WHERE id = $1`, [connId]);

      await client.query('SAVEPOINT bad_mode');
      await expect(client.query(`UPDATE services SET selectability = 'invalid_mode' WHERE id = $1`, [connId]))
        .rejects.toMatchObject({ code: '23514' });
      await client.query('ROLLBACK TO SAVEPOINT bad_mode');

      const gwP = String((await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
         VALUES ('service', $1, $1, 'active', 'user', $2, 'sd-c1 gw', $3::jsonb) RETURNING id`,
        [`sdc1-chk-gw-${tag()}`, owner, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
      )).rows[0].id);
      const gwId = crypto.randomUUID();
      await client.query(
        `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version)
         VALUES ($1, $2, $2, 'gateway', 'published', $3, 1)`,
        [gwId, `sdc1-gw-${tag()}`, gwP],
      );
      await client.query(`UPDATE services SET selectability = 'on_approval' WHERE id = $1`, [gwId]);

      const plainSvcId = crypto.randomUUID();
      await client.query(
        `INSERT INTO services (id, slug, name, kind, status)
         VALUES ($1, $2, $2, 'service', 'published')`,
        [plainSvcId, `sdc1-plain-${tag()}`],
      );
      await client.query('SAVEPOINT bad_kind_mode');
      await expect(client.query(`UPDATE services SET selectability = 'shared' WHERE id = $1`, [plainSvcId]))
        .rejects.toMatchObject({ code: '23514' });
      await client.query('ROLLBACK TO SAVEPOINT bad_kind_mode');

      const dummyTaskId = crypto.randomUUID();
      await client.query(
        `INSERT INTO task_role_namings (target_type, target_id, role, service_id, basis)
         VALUES ('task', $1, 'implementer', $2, 'legacy')`,
        [dummyTaskId, connId],
      );
      await client.query('SAVEPOINT dup_pk');
      await expect(client.query(
        `INSERT INTO task_role_namings (target_type, target_id, role, service_id, basis)
         VALUES ('task', $1, 'implementer', $2, 'owner')`,
        [dummyTaskId, connId],
      )).rejects.toMatchObject({ code: '23505' });
      await client.query('ROLLBACK TO SAVEPOINT dup_pk');

      await client.query('SAVEPOINT bad_basis');
      await expect(client.query(
        `INSERT INTO task_role_namings (target_type, target_id, role, service_id, basis)
         VALUES ('task', $1, 'shepherd', $2, 'forged')`,
        [dummyTaskId, connId],
      )).rejects.toMatchObject({ code: '23514' });
      await client.query('ROLLBACK TO SAVEPOINT bad_basis');
    });
  });

  test('SD-C1 migration 219 rewinds cleanly and backfills all legacy Connector/Gateway namings once', async () => {
    await replayInRolledBackTransaction(pool, 'migration-219-rewind-backfill', async (client) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, '219_connector_selectability.sql');
      await client.query(`
        DROP TRIGGER IF EXISTS trg_services_clear_consent_on_change ON services;
        DROP TABLE IF EXISTS task_run_content_fingerprints;
        DROP TABLE IF EXISTS connector_selectability_settings;
        DROP TABLE IF EXISTS task_role_namings;
        ALTER TABLE services DROP CONSTRAINT IF EXISTS services_selectability_kind_check;
        ALTER TABLE services DROP CONSTRAINT IF EXISTS services_selectability_check;
        ALTER TABLE services
          DROP COLUMN IF EXISTS selectability,
          DROP COLUMN IF EXISTS selectability_set_by_principal_id,
          DROP COLUMN IF EXISTS selectability_set_at;
      `);

      const ownerId = String((await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, role)
         VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
        [`sdc1-bf-owner-${tag()}`],
      )).rows[0].id);
      const personId = String((await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, role)
         VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
        [`sdc1-bf-person-${tag()}`],
      )).rows[0].id);

      const mkSvcP = async (suffix: string): Promise<string> => String((await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
         VALUES ('service', $1, $1, 'active', 'user', $2, 'bf test', $3::jsonb) RETURNING id`,
        [`sdc1-bf-${suffix}-${tag()}`, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
      )).rows[0].id);

      const pC1 = await mkSvcP('c1');
      const pC2 = await mkSvcP('c2');
      const pG1 = await mkSvcP('g1');

      const sC1 = crypto.randomUUID();
      const sC2 = crypto.randomUUID();
      const sG1 = crypto.randomUUID();
      const sPlain = crypto.randomUUID();

      await client.query(
        `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version) VALUES
          ($1, $5, $5, 'connector', 'published', $2, 1),
          ($3, $6, $6, 'connector', 'published', $4, 1)`,
        [sC1, pC1, sC2, pC2, `bf-c1-${tag()}`, `bf-c2-${tag()}`],
      );
      await client.query(
        `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version)
         VALUES ($1, $3, $3, 'gateway', 'published', $2, 1)`,
        [sG1, pG1, `bf-g1-${tag()}`],
      );
      await client.query(
        `INSERT INTO services (id, slug, name, kind, status)
         VALUES ($1, $2, $2, 'service', 'published')`,
        [sPlain, `bf-plain-${tag()}`],
      );
      for (const sid of [sC1, sC2, sG1, sPlain]) {
        await client.query(
          `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
           VALUES ($1, 1, '{}'::jsonb, $2)`,
          [sid, 'a'.repeat(64)],
        );
      }

      const projectId = String((await client.query(
        `INSERT INTO projects (name, owner_principal_id, default_shepherd_principal_id, default_verifier_principal_id)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [`bf-proj-${tag()}`, ownerId, pC1, personId],
      )).rows[0].id);
      const phaseId = String((await client.query(
        `INSERT INTO phases (project_id, name, default_verifier_principal_id)
         VALUES ($1, $2, $3) RETURNING id`,
        [projectId, `bf-phase-${tag()}`, pC2],
      )).rows[0].id);

      const t1 = String((await client.query(
        `INSERT INTO tasks (title, project_id, phase_id, owner_principal_id, execution_service_id, execution_descriptor_version, shepherd_principal_id, verifier_principal_id)
         VALUES ($1, $2, $3, $4, $5, 1, $6, $7) RETURNING id`,
        [`bf-t1-${tag()}`, projectId, phaseId, ownerId, sC1, pC2, pG1],
      )).rows[0].id);
      const t2 = String((await client.query(
        `INSERT INTO tasks (title, project_id, owner_principal_id, execution_service_id, execution_descriptor_version)
         VALUES ($1, $2, $3, $4, 1) RETURNING id`,
        [`bf-t2-${tag()}`, projectId, ownerId, sPlain],
      )).rows[0].id);

      // Seed task_role_profiles + scope_default_role_profiles
      await client.query(
        `INSERT INTO task_role_profiles (task_id, role, service_id, descriptor_version) VALUES
          ($1, 'implementer', $2, 1),
          ($3, 'verifier', $4, 1)`,
        [t1, sC2, t2, sC1],
      );
      await client.query(
        `INSERT INTO scope_default_role_profiles (scope_type, scope_id, role, service_id, descriptor_version)
         VALUES ('project', $1, 'verifier', $2, 1)`,
        [projectId, sG1],
      );

      // Run 219 twice to confirm replay idempotency with populated data
      await client.query(MIGRATION_SQL);
      await client.query(MIGRATION_SQL);

      const rows = await client.query(
        `SELECT target_type, target_id::text AS target_id, role, service_id::text AS service_id,
                named_by_principal_id, basis, approval_id
           FROM task_role_namings
          WHERE target_id = ANY($1::uuid[])
          ORDER BY target_type, target_id, role`,
        [[projectId, phaseId, t1, t2]],
      );
      expect(rows.rows.map((r: any) => ({
        target_type: r.target_type,
        target_id: r.target_id,
        role: r.role,
        service_id: r.service_id,
        named_by_principal_id: r.named_by_principal_id,
        basis: r.basis,
        approval_id: r.approval_id,
      }))).toEqual([
        { target_type: 'phase', target_id: phaseId, role: 'verifier', service_id: sC2, named_by_principal_id: null, basis: 'legacy', approval_id: null },
        { target_type: 'project', target_id: projectId, role: 'shepherd', service_id: sC1, named_by_principal_id: null, basis: 'legacy', approval_id: null },
        { target_type: 'project', target_id: projectId, role: 'verifier', service_id: sG1, named_by_principal_id: null, basis: 'legacy', approval_id: null },
        { target_type: 'task', target_id: t1, role: 'implementer', service_id: sC1, named_by_principal_id: null, basis: 'legacy', approval_id: null },
        { target_type: 'task', target_id: t1, role: 'shepherd', service_id: sC2, named_by_principal_id: null, basis: 'legacy', approval_id: null },
        { target_type: 'task', target_id: t1, role: 'verifier', service_id: sG1, named_by_principal_id: null, basis: 'legacy', approval_id: null },
        { target_type: 'task', target_id: t2, role: 'verifier', service_id: sC1, named_by_principal_id: null, basis: 'legacy', approval_id: null },
      ].sort((a, b) =>
        `${a.target_type}:${a.target_id}:${a.role}`.localeCompare(`${b.target_type}:${b.target_id}:${b.role}`)));
    });
  });

  test('SD-C1 3-place approvals target census and PG approvals_target_type_check match all 89 targets', async () => {
    expect(SD_C1_CONNECTOR_SELECTABILITY_TARGET_TYPES).toEqual([
      'task.connector_selection',
      'service.selectability_share',
    ]);
    // Runner identity S1 (card 7ad3f3f0): 88 -> 89 for connector.invoker_disclosure (migration 234).
    expect(CHANGE_TARGET_TYPES).toHaveLength(89);

    const dbCheck = await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approvals_target_type_check'`,
    );
    expect(dbCheck.rows).toHaveLength(1);
    const dbTargets = parseSqlQuotedList(String(dbCheck.rows[0].def));
    const expectedSorted = Array.from(CHANGE_TARGET_TYPES).sort();
    expect(dbTargets).toEqual(expectedSorted);

    const fileTargetCheck = replayedChecks(MIGRATION_SQL).find(
      (c) => c.table === 'approvals' && c.constraint === 'approvals_target_type_check',
    );
    expect(fileTargetCheck).toBeDefined();
    expect(parseSqlQuotedList(fileTargetCheck!.predicate)).toEqual(expectedSorted.filter((t) => t !== 'task.execution_settings' && t !== 'principal.quota' && t !== 'connector.invoker_disclosure'));

    for (const target of SD_C1_CONNECTOR_SELECTABILITY_TARGET_TYPES) {
      expect(CHANGE_TARGET_TABLE.has(target)).toBe(true);
      expect(CHANGE_TARGET_CLASS[target]).toBe('H');
      expect(CHANGE_TARGET_SLICE[target]).toBe('SD-C2');
      expect((UNRENDERED_CHANGE_TARGET_TYPES as readonly string[]).includes(target)).toBe(true);
    }
  });

  test('SD-C1 decider standing for task.connector_selection and service.selectability_share matches §3(c) on PG16', async () => {
    await replayInRolledBackTransaction(pool, 'sd-c1-decider-standing', async (client) => {
      const ownerId = String((await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, role)
         VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
        [`sdc1-dec-owner-${tag()}`],
      )).rows[0].id);
      const strangerId = String((await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, role)
         VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
        [`sdc1-dec-stranger-${tag()}`],
      )).rows[0].id);
      const adminId = String((await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, role)
         VALUES ('human', $1, $1, 'active', 'admin') RETURNING id`,
        [`sdc1-dec-admin-${tag()}`],
      )).rows[0].id);
      const rootId = String((await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, role)
         VALUES ('human', $1, $1, 'active', 'admin') RETURNING id`,
        [`sdc1-dec-root-${tag()}`],
      )).rows[0].id);

      const personSvcP = String((await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
         VALUES ('service', $1, $1, 'active', 'user', $2, 'person conn', $3::jsonb) RETURNING id`,
        [`sdc1-person-conn-${tag()}`, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
      )).rows[0].id);
      const nonPersonSvcP = String((await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id)
         VALUES ('service', $1, $1, 'active', 'user', NULL) RETURNING id`,
        [`sdc1-system-conn-${tag()}`],
      )).rows[0].id);

      const personSvcId = crypto.randomUUID();
      const nonPersonSvcId = crypto.randomUUID();
      await client.query(
        `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version) VALUES
          ($1, $3, $3, 'connector', 'published', $2, 1),
          ($4, $6, $6, 'connector', 'published', $5, 1)`,
        [personSvcId, personSvcP, `dec-person-${tag()}`, nonPersonSvcId, nonPersonSvcP, `dec-nonperson-${tag()}`],
      );

      const selPersonRowId = crypto.randomUUID();
      await client.query(
        `INSERT INTO approvals (id, kind, status, requester_principal_id, session_evidence, reason, requested_scopes, pending_expires_at, target_type, target_id, change_spec)
         VALUES ($1, 'change', 'pending', $2, '{"authMethod":"sso"}'::jsonb, 'SD-C1 decider standing verification reason text', '[]'::jsonb, NOW() + interval '1 hour', 'task.connector_selection', $3, $4::jsonb)`,
        [selPersonRowId, strangerId, personSvcId, JSON.stringify({ requested: { serviceId: personSvcId } })],
      );

      const selGroupRowId = crypto.randomUUID();
      await client.query(
        `INSERT INTO approvals (id, kind, status, requester_principal_id, session_evidence, reason, requested_scopes, pending_expires_at, target_type, target_id, change_spec)
         VALUES ($1, 'change', 'pending', $2, '{"authMethod":"sso"}'::jsonb, 'SD-C1 decider standing verification reason text', '[]'::jsonb, NOW() + interval '1 hour', 'task.connector_selection', $3, $4::jsonb)`,
        [selGroupRowId, strangerId, nonPersonSvcId, JSON.stringify({ requested: { serviceId: nonPersonSvcId } })],
      );

      const shareRowId = crypto.randomUUID();
      await client.query(
        `INSERT INTO approvals (id, kind, status, requester_principal_id, session_evidence, reason, requested_scopes, pending_expires_at, target_type, target_id, change_spec)
         VALUES ($1, 'change', 'pending', $2, '{"authMethod":"sso"}'::jsonb, 'SD-C1 selectability share standing verification text', '[]'::jsonb, NOW() + interval '1 hour', 'service.selectability_share', $3, $4::jsonb)`,
        [shareRowId, ownerId, personSvcId, JSON.stringify({ requested: { reason: 'share with team' } })],
      );

      const rowPerson = { id: selPersonRowId, target_type: 'task.connector_selection' };
      const rowGroup = { id: selGroupRowId, target_type: 'task.connector_selection' };
      const rowShare = { id: shareRowId, target_type: 'service.selectability_share' };

      // 1. Human-owned Connector: owner stored login session passes; token / admin / root / stranger fail.
      expect(await changeRequestService.changeDeciderArm(
        client,
        { principalId: ownerId, isRoot: false, administratorOk: false, authMethod: 'session' },
        rowPerson,
      )).toEqual({ standing: 'owner', refusal: null });

      expect((await changeRequestService.changeDeciderArm(
        client,
        { principalId: ownerId, isRoot: false, administratorOk: false, authMethod: 'api_key' },
        rowPerson,
      )).refusal?.code).toBe('DECIDER_SESSION_KIND');

      expect((await changeRequestService.changeDeciderArm(
        client,
        { principalId: adminId, isRoot: false, administratorOk: true, authMethod: 'session' },
        rowPerson,
      )).refusal?.code).toBe('APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR');

      expect((await changeRequestService.changeDeciderArm(
        client,
        { principalId: rootId, isRoot: true, administratorOk: true, authMethod: 'session' },
        rowPerson,
      )).refusal?.code).toBe('APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR');

      // 2. Non-person-owned Connector: root and administrator stored login sessions decide (Q2 C / E1282); ordinary user refused.
      expect(await changeRequestService.changeDeciderArm(
        client,
        { principalId: adminId, isRoot: false, administratorOk: true, authMethod: 'session' },
        rowGroup,
      )).toEqual({ standing: 'administrator', refusal: null });

      expect(await changeRequestService.changeDeciderArm(
        client,
        { principalId: rootId, isRoot: true, administratorOk: true, authMethod: 'session' },
        rowGroup,
      )).toEqual({ standing: 'root', refusal: null });

      expect((await changeRequestService.changeDeciderArm(
        client,
        { principalId: ownerId, isRoot: false, administratorOk: false, authMethod: 'session' },
        rowGroup,
      )).refusal?.code).toBe('APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR');

      // 3. service.selectability_share: administrator / root stored login sessions decide (Q9 B / E1283); owner refused.
      expect(await changeRequestService.changeDeciderArm(
        client,
        { principalId: adminId, isRoot: false, administratorOk: true, authMethod: 'session' },
        rowShare,
      )).toEqual({ standing: 'administrator', refusal: null });

      expect(await changeRequestService.changeDeciderArm(
        client,
        { principalId: rootId, isRoot: true, administratorOk: true, authMethod: 'session' },
        rowShare,
      )).toEqual({ standing: 'root', refusal: null });

      expect((await changeRequestService.changeDeciderArm(
        client,
        { principalId: ownerId, isRoot: false, administratorOk: false, authMethod: 'session' },
        rowShare,
      )).refusal?.code).toBe('APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR');
    });
  });

  test('SD-C1 connectorSelectabilityEnforced defaults FALSE and real routes allow cross-owner personal Connectors', async () => {
    const settings = await connectorSelectabilitySettingsService.getSettings(pool);
    expect(settings.connectorSelectabilityEnforced).toBe(false);
    expect(await connectorSelectabilitySettingsService.isEnforced(pool)).toBe(false);

    const ownerA = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role)
       VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
      [`sdc1-sw-a-${tag()}`],
    )).rows[0].id);
    const ownerB = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role)
       VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
      [`sdc1-sw-b-${tag()}`],
    )).rows[0].id);

    const connAP = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', 'user', $2, 'caller A', $3::jsonb) RETURNING id`,
      [`sdc1-sw-conna-${tag()}`, ownerA, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id);
    const connBP = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', 'user', $2, 'personal B', $3::jsonb) RETURNING id`,
      [`sdc1-sw-connb-${tag()}`, ownerB, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id);

    const svcBId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version)
       VALUES ($1, $2, $2, 'connector', 'published', $3, 1)`,
      [svcBId, `sdc1-personal-b-${tag()}`, connBP],
    );
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
       VALUES ($1, 1, $2::jsonb, $3)`,
      [svcBId, JSON.stringify({ options: [], units: [{ unitRef: 'implement' }] }), 'b'.repeat(64)],
    );

    // Caller under ownerA can invoke/read ownerB's Connector when granted object access;
    // selectability starts 'personal' and enforcement is OFF, so POST /tasks & PATCH /tasks/:id/roles succeed.
    for (const who of [ownerA, connAP]) {
      for (const verb of ['read', 'invoke']) {
        await pool.query(
          `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
           VALUES ('principal', $1, 'service', $2, $3, $4) ON CONFLICT DO NOTHING`,
          [who, svcBId, verb, ownerB],
        );
      }
    }

    await principalService.issueCredential(
      {
        principalId: connBP,
        scopes: ['tasks:read', 'tasks:write', 'tasks:shepherd'],
        transport: 'any',
      },
      { principalId: ownerB, handle: 'sdc1-personal-b-cred', authMethod: 'system' },
    );

    const cred = await principalService.issueCredential(
      {
        principalId: connAP,
        scopes: ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'services:read', 'services:invoke'],
        transport: 'any',
      },
      { principalId: ownerA, handle: 'sdc1-caller', authMethod: 'system' },
    );
    const caller: Caller = { id: connAP, bearer: { Authorization: `Bearer ${cred.fullKey}` } };

    const projectId = String((await pool.query(
      `INSERT INTO projects (name, owner_principal_id) VALUES ($1, $2) RETURNING id`,
      [`sdc1-sw-proj-${tag()}`, ownerA],
    )).rows[0].id);
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, 'project', $2, 'write', $3),
              ('principal', $1, 'project', $2, 'read', $3),
              ('principal', $4, 'project', $2, 'read', $3),
              ('principal', $5, 'project', $2, 'read', $3)`,
      [connAP, projectId, ownerA, ownerB, connBP],
    );

    const createRes = await rest(caller, 'POST', '/tasks', {
      title: `SD-C1 switch-off task ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: svcBId, descriptorVersion: 1 },
    });
    expect(createRes.status).toBe(201);
    const taskId = String(createRes.body.task.id);

    const ownerASession = await loginSessionService.mint({ principalId: ownerA });
    const ownerACookie = { Cookie: `${SESSION_COOKIE_NAME}=${ownerASession.token}` };
    const roleRes = await rest(ownerACookie, 'PATCH', `/tasks/${taskId}/roles`, {
      shepherdPrincipalId: connBP,
    });
    expect(roleRes.status).toBe(200);

    const profileRes = await rest(ownerACookie, 'PATCH', `/tasks/${taskId}`, {
      roleProfiles: {
        shepherd: { serviceId: svcBId, descriptorVersion: 1 },
      },
    });
    expect(profileRes.status).toBe(200);
  });
});
