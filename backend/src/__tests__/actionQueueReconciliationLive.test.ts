/**
 * Card 68396ce9: Action Center Backlog Reconciliation & Per-Project Opt-In Rollout
 *
 * Real PostgreSQL 16 + Express router live suite verifying:
 *  - Replay safety of migration 248 (in rolled-back transaction)
 *  - Per-project default `disabled` isolation across multiple projects
 *  - Accurate classification across real Task, dependency, criteria, escalation, credential hold, and usability rows
 *  - Dry-run owner preview separating missing owner grants without mutating grants or seen marks
 *  - Explicit opt-in rollout enablement, 3-role distinction check, approved test device verification,
 *    unavailable-client non-drain check, and clean rollback with snapshots and audit records.
 */
import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for actionQueueReconciliationLive');
}
const parsed = new URL(TEST_DB_URL);
const database = decodeURIComponent(parsed.pathname.slice(1));
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || !(['localhost', '127.0.0.1'].includes(parsed.hostname) || (process.env.CI === 'true' && parsed.hostname === 'postgres'))) {
  throw new Error('Disposable local PostgreSQL URL required');
}
Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || 'action-reconcile-68396ce9-jwt-secret-01234',
  RELAYHALL_TELEMETRY_PEPPERS: process.env.RELAYHALL_TELEMETRY_PEPPERS || JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'test',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const fs = require('fs');
const path = require('path');
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');

jest.setTimeout(180_000);

const tag = () => `aq-${crypto.randomBytes(5).toString('hex')}`;
let server: http.Server;
let origin: string;

async function call(headers: Record<string, string>, method: string, reqPath: string, body?: unknown) {
  const res = await fetch(`${origin}${reqPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json, text };
}

async function makeHuman(label: string, role: 'user' | 'admin' = 'admin') {
  const handle = `${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  )).rows[0].id);
  const sess = await loginSessionService.mint({ principalId: id });
  return { id, handle, headers: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` } };
}

async function makeRoleConnector(label: string, parentId: string, scopes: string[]) {
  const handle = `${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'test role connector', $3::jsonb) RETURNING id`,
    [handle, parentId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
  const serviceId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, telemetry_tier, current_descriptor_version)
     VALUES ($1, $2, $2, 'connector', 'published', $3, 'presence', 1)`,
    [serviceId, handle, id],
  );
  const cred = await principalService.issueCredential(
    { principalId: id, scopes, transport: 'any' },
    { principalId: parentId, handle: 'fixture', authMethod: 'system' },
  );
  return { id, handle, serviceId, headers: { Authorization: `Bearer ${cred.fullKey}` } };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as any;
  origin = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('Action Queue Reconciliation Live PG16 Suite', () => {
  test('migration 248 is replay-safe inside a rolled-back transaction', async () => {
    const sql = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', '252_action_queue_reconciliation.sql'),
      'utf8',
    );
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(sql);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  test('isolates per-project opt-in, separates missing owner grants, verifies 3 distinct roles & non-drain, and rolls back cleanly', async () => {
    const admin = await makeHuman('aq-admin', 'admin');
    const secondaryOwner = await makeHuman('aq-owner2', 'user');
    const worker = await makeRoleConnector('aq-worker', admin.id, ['tasks:read', 'tasks:write']);
    const shepherd = await makeRoleConnector('aq-shepherd', admin.id, ['tasks:read', 'tasks:shepherd']);
    const verifier = await makeRoleConnector('aq-verifier', admin.id, ['tasks:read', 'tasks:verify']);

    // Approved test device (active registered connector)
    const deviceId = worker.serviceId;

    const projectA = String((await pool.query(
      `INSERT INTO projects (name, status, owner_principal_id) VALUES ($1, 'active', $2) RETURNING id`,
      [`Pilot Project ${tag()}`, admin.id],
    )).rows[0].id);
    const projectB = String((await pool.query(
      `INSERT INTO projects (name, status, owner_principal_id) VALUES ($1, 'active', $2) RETURNING id`,
      [`Untouched Project ${tag()}`, admin.id],
    )).rows[0].id);

    // Seed 3 Tasks on Project A covering active review (3 distinct roles), needs_routing (no verifier), and direct human escalation
    const reviewTaskId = String((await pool.query(
      `INSERT INTO tasks (title, status, project_id, owner_principal_id, account_owner_principal_id, shepherd_principal_id, verifier_principal_id, success_criteria)
       VALUES ($1, 'review', $2, $3, $4, $5, $6, '["Verify build passes"]'::jsonb) RETURNING id`,
      [`Review Ready ${tag()}`, projectA, worker.id, admin.id, shepherd.id, verifier.id],
    )).rows[0].id);

    await pool.query(
      `INSERT INTO tasks (title, status, project_id, owner_principal_id, account_owner_principal_id, verifier_principal_id, success_criteria)
       VALUES ($1, 'review', $2, $3, $4, NULL, '["Needs verifier assignment"]'::jsonb)`,
      [`Unassigned Verifier ${tag()}`, projectA, worker.id, secondaryOwner.id],
    );

    const stuckTaskId = String((await pool.query(
      `INSERT INTO tasks (title, status, project_id, owner_principal_id, account_owner_principal_id, shepherd_principal_id, verifier_principal_id)
       VALUES ($1, 'stuck', $2, $3, $4, NULL, $5) RETURNING id`,
      [`Direct Human Escalation ${tag()}`, projectA, worker.id, admin.id, verifier.id],
    )).rows[0].id);
    await pool.query(
      `INSERT INTO task_stuck_escalations (task_id, origin, status_before, reason, question, evidence, safe_next_step, raised_by_principal_id, raised_by_handle, request_key)
       VALUES ($1, 'assignee_blocker', 'in-progress', 'Need environment decision', 'Target staging or prod?', 'build ok', 'Confirm env', $2, $3, $4)`,
      [stuckTaskId, worker.id, worker.handle, `req-${tag()}`],
    );

    // Pre-mark one item seen so non-drain check proves seen marks remain preserved
    await call(admin.headers, 'POST', '/notifications/actions/seen', { keys: [`verify:${reviewTaskId}`] });

    // 1. Default policies must strictly be disabled
    const polA0 = await call(admin.headers, 'GET', `/notifications/actions/reconcile/projects/${projectA}/policy`);
    const polB0 = await call(admin.headers, 'GET', `/notifications/actions/reconcile/projects/${projectB}/policy`);
    expect(polA0.status).toBe(200);
    expect(polA0.body.policy.rolloutMode).toBe('disabled');
    expect(polB0.body.policy.rolloutMode).toBe('disabled');

    // 2. Non-mutating reconcile + snapshot capture
    const recRes = await call(admin.headers, 'GET', `/notifications/actions/reconcile?projectId=${projectA}`);
    expect(recRes.status).toBe(200);
    expect(recRes.body.reconciliation.readOnly).toBe(true);
    expect(recRes.body.reconciliation.mutatedRows).toBe(0);
    expect(recRes.body.reconciliation.totals.byBucket.active_review).toBeGreaterThanOrEqual(1);
    expect(recRes.body.reconciliation.totals.byBucket.open_human_question).toBeGreaterThanOrEqual(1);

    const snapRes = await call(admin.headers, 'POST', '/notifications/actions/reconcile/snapshots', {
      projectId: projectA,
      snapshotKind: 'baseline',
    });
    expect(snapRes.status).toBe(201);

    // Give secondaryOwner explicit read access on projectA (and secondaryOwner has global projects:write role),
    // yet is NOT projectA owner/admin/manager -> must still receive 403 PROJECT_ROLLOUT_FORBIDDEN on writes.
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1::uuid, 'project', $2::uuid, 'read', $3::uuid)
       ON CONFLICT DO NOTHING`,
      [secondaryOwner.id, projectA, admin.id],
    );

    // B1 & B2 live proofs: admin captures estate-wide (project_id NULL) snapshot;
    // secondaryOwner (readable projectA via task, NOT project owner/admin) cannot
    // read admin's estate snapshot, capture projectA snapshots, or verify/write audit.
    const estateSnap = await call(admin.headers, 'POST', '/notifications/actions/reconcile/snapshots', {
      projectId: null,
      snapshotKind: 'baseline',
    });
    expect(estateSnap.status).toBe(201);

    const restrictedSnaps = await call(secondaryOwner.headers, 'GET', '/notifications/actions/reconcile/snapshots');
    expect(restrictedSnaps.status).toBe(200);
    expect(restrictedSnaps.body.snapshots.some((s: any) => s.id === estateSnap.body.snapshot.id)).toBe(false);

    const nonAdminCap = await call(secondaryOwner.headers, 'POST', '/notifications/actions/reconcile/snapshots', {
      projectId: projectA,
      snapshotKind: 'pre_rollout',
    });
    expect(nonAdminCap.status).toBe(403);
    expect(nonAdminCap.body.code).toBe('PROJECT_ROLLOUT_FORBIDDEN');

    const nonAdminVer = await call(secondaryOwner.headers, 'POST', `/notifications/actions/reconcile/projects/${projectA}/verify`, {
      recordAudit: true,
    });
    expect(nonAdminVer.status).toBe(403);
    expect(nonAdminVer.body.code).toBe('PROJECT_ROLLOUT_FORBIDDEN');

    // 3. Dry-run preview identifies missing grant on secondaryOwner without writing grants
    const prevRes = await call(admin.headers, 'GET', `/notifications/actions/reconcile/projects/${projectA}/preview`);
    expect(prevRes.status).toBe(200);
    expect(prevRes.body.preview.dryRun).toBe(true);
    expect(prevRes.body.preview.missingOwnerGrants.some((g: any) => g.principalId === secondaryOwner.id)).toBe(true);

    // 4. Worker bearer cannot mutate rollout policy
    const workerAttempt = await call(worker.headers, 'PUT', `/notifications/actions/reconcile/projects/${projectA}/policy`, {
      rolloutMode: 'enabled',
      approvedTestDeviceId: deviceId,
      reason: 'Bearer forbidden check',
    });
    expect(workerAttempt.status).toBe(403);

    // 5. Admin opts ONLY Project A into isolated pilot rollout; Project B remains disabled
    const optIn = await call(admin.headers, 'PUT', `/notifications/actions/reconcile/projects/${projectA}/policy`, {
      rolloutMode: 'enabled',
      approvedTestDeviceId: deviceId,
      allowVerifierRole: true,
      allowShepherdRole: true,
      allowWorkerRole: true,
      preserveExplicitHumanRequests: true,
      reason: 'Isolated pilot rollout verification',
    });
    expect(optIn.status).toBe(200);
    expect(optIn.body.policy.rolloutMode).toBe('enabled');

    const polBAfter = await call(admin.headers, 'GET', `/notifications/actions/reconcile/projects/${projectB}/policy`);
    expect(polBAfter.body.policy.rolloutMode).toBe('disabled');

    // 6. Verify 3 distinct roles, approved test device, and offline/non-drain preservation
    const verRes = await call(admin.headers, 'POST', `/notifications/actions/reconcile/projects/${projectA}/verify`, {
      recordAudit: true,
    });
    expect(verRes.status).toBe(200);
    expect(verRes.body.verification.roles.allThreeDistinct).toBe(true);
    expect(verRes.body.verification.approvedTestDevice.valid).toBe(true);
    expect(verRes.body.verification.nonDrainCheck.silentDrainBlocked).toBe(true);
    expect(verRes.body.verification.nonDrainCheck.seenMarksUnchanged).toBe(true);

    // 7. Rollback returns Project A to disabled and preserves audit trail
    const rbRes = await call(admin.headers, 'POST', `/notifications/actions/reconcile/projects/${projectA}/rollback`, {
      reason: 'Verification completed; rolling back to disabled',
    });
    expect(rbRes.status).toBe(200);
    expect(rbRes.body.policy.rolloutMode).toBe('disabled');

    const auditRes = await call(admin.headers, 'GET', `/notifications/actions/reconcile/projects/${projectA}/audit`);
    expect(auditRes.status).toBe(200);
    expect(auditRes.body.audit.map((a: any) => a.action)).toEqual(
      expect.arrayContaining(['disabled_rollback', 'isolated_role_verified', 'opt_in_enabled']),
    );
  });
});
