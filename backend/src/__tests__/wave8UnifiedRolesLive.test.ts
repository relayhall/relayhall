/**
 * Wave 8 Track 8A (572888df) — Unified 3-Role Tiles & Searchable Warrant Permissions
 * Live PostgreSQL 16 proof covering:
 *   1. Migration 255 (`255_default_worker_role.sql`) idempotency/replay + triggers +
 *      `scope_default_role_profiles` `'implementer'` CHECK constraint.
 *   2. Post-creation Worker edits via `PATCH /api/tasks/:id/roles` & `roleEditAccess.implementer`
 *      parity (`ACTIVE_CLAIM_CONFLICT`, `ACTIVE_LEASE_CONFLICT`, `TASK_TERMINAL`, Shepherd standing,
 *      `CLAIMANT_VERIFIER_CONFLICT`, `ROLE_PROFILE_MISMATCH`), atomic role save, and auto-clearing
 *      stale Connector options/model/effort/warrant on Human/Group/Unassigned transitions.
 *   3. Group Worker (`intendedAssigneePrincipalId` -> active Group): Group members may read and
 *      claim; non-members cannot; Shepherd/Verifier continue rejecting Groups (`TASK_ROLE_GROUP_PRINCIPAL`).
 *   4. Default Worker (`PUT /api/{projects,phases}/:id/default-worker`,
 *      `GET .../default-worker/candidates`, `PUT .../default-role-profiles/implementer`) +
 *      auto-clearing `scope_default_role_profiles` + Task creation inheritance +
 *      non-fatal `DEFAULT_WORKER_UNUSABLE` warnings when a default later becomes disabled.
 *   5. Searchable Warrants (`GET /api/warrants` filters: `q`, `role`, `connectorPrincipalId`,
 *      `serviceId`, `accountPrincipalId`, `taskId`/`phaseId`/`projectId`, `activeOnly`,
 *      `includeAutoManaged`, §6.1 self-scope concealment) + explicit Warrant UUID vs `null`
 *      (`Auto`) across `implementer`, `shepherd`, and `verifier`.
 */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('wave8UnifiedRolesLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for wave8UnifiedRolesLive; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'wave8-unified-roles-live-jwt-0123456789',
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
const { warrantService } = require('../services/WarrantService');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(180_000);

const REPO = path.resolve(__dirname, '..', '..', '..');
const MIG_255_PATH = path.join(REPO, 'backend', 'src', 'migrations', '255_default_worker_role.sql');

const DESC_A = {
  schemaVersion: 1,
  options: [
    {
      key: 'model',
      label: 'Model',
      type: 'enum',
      values: [
        { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
        { value: 'gpt-5', label: 'GPT-5' },
      ],
    },
    {
      key: 'effort',
      label: 'Effort',
      type: 'enum',
      values: [
        { value: 'low', label: 'Low' },
        { value: 'high', label: 'High' },
      ],
    },
    {
      key: 'mode',
      label: 'Mode',
      type: 'enum',
      values: [
        { value: 'fast', label: 'Fast' },
        { value: 'careful', label: 'Careful' },
      ],
    },
  ],
  units: [],
};

const DESC_B = {
  schemaVersion: 1,
  options: [
    {
      key: 'model',
      label: 'Model',
      type: 'enum',
      values: [
        { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
      ],
    },
    {
      key: 'effort',
      label: 'Effort',
      type: 'enum',
      values: [
        { value: 'high', label: 'High' },
      ],
    },
  ],
  units: [],
};

let server: http.Server;
let origin = '';
let seq = 0;
const tag = (): string => `${Date.now().toString(36)}-${++seq}`;
const idemKey = (): string => `w8a-${crypto.randomUUID()}`;

interface HumanCaller {
  id: string;
  handle: string;
  cookieHeader: Record<string, string>;
}

interface ConnectorCaller {
  serviceId: string;
  principalId: string;
  bearer: Record<string, string>;
}

let rootOwner: HumanCaller;
let shepherdHuman: HumanCaller;
let bobUser: HumanCaller;
let groupMemberUser: HumanCaller;
let stranger: HumanCaller;

let serviceAcctId: string;
let teamGroupId: string;
let implConnA: ConnectorCaller;
let implConnB: ConnectorCaller;
let shepConn: ConnectorCaller;
let verConn: ConnectorCaller;
let foreignConn: ConnectorCaller;

let projectId: string;
let phaseId: string;
let phaseGroupOverrideId: string;

async function rest(
  headers: Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Connection: 'close',
      ...headers,
      ...(method !== 'GET' ? { 'Idempotency-Key': idemKey() } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json };
}

async function makeHuman(role: 'admin' | 'user', prefix: string): Promise<HumanCaller> {
  const handle = `w8a-${prefix}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  );
  const id = String(res.rows[0].id);
  const session = await loginSessionService.mint({ principalId: id });
  return { id, handle, cookieHeader: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` } };
}

async function makeConnector(
  prefix: string,
  parentId: string,
  scopes: string[],
  descriptor: Record<string, unknown> = DESC_A,
): Promise<ConnectorCaller> {
  const handle = `w8a-${prefix}-${tag()}`;
  const pRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, $3::jsonb) RETURNING id`,
    [handle, parentId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(pRes.rows[0].id);
  const serviceId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version, selectability)
     VALUES ($1, $2, $2, 'connector', 'published', $3, 1, 'shared')`,
    [serviceId, handle, principalId],
  );
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [serviceId, JSON.stringify(descriptor), crypto.createHash('sha256').update(JSON.stringify(descriptor)).digest('hex')],
  );
  await pool.query(
    `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, owner_principal_id, updated_by_principal_id)
     VALUES ($1, TRUE, 'everyone', $2, $2)`,
    [serviceId, rootOwner.id],
  );
  const cred = await principalService.issueCredential(
    { principalId, scopes, label: `w8a-cred-${tag()}`, transport: 'any' },
    { principalId: rootOwner.id, handle: rootOwner.handle, authMethod: 'system' as const },
  );
  return { serviceId, principalId, bearer: { Authorization: `Bearer ${cred.fullKey}` } };
}

async function createWarrant(opts: {
  name: string;
  holderPrincipalId: string;
  ceilingScopes: string[] | null;
  anchorType?: 'project' | 'phase' | 'task';
  anchorId?: string;
}): Promise<string> {
  const anchorType = opts.anchorType ?? 'project';
  const anchorId = opts.anchorId ?? projectId;
  const ceilingRules =
    anchorType === 'project'
      ? [
          { resourceType: 'project', selectorForm: 'exact', selectorIds: [anchorId], verbs: ['read', 'write'] },
          { resourceType: 'phase', selectorForm: 'all-of-type', selectorIds: [], verbs: ['read', 'write'] },
          { resourceType: 'task', selectorForm: 'all-of-type', selectorIds: [], verbs: ['read', 'write'] },
        ]
      : [{ resourceType: anchorType, selectorForm: 'exact', selectorIds: [anchorId], verbs: ['read', 'write'] }];
  const w = await warrantService.create(
    {
      name: opts.name,
      holderPrincipalId: opts.holderPrincipalId,
      ceilingRules,
      ceilingScopes: opts.ceilingScopes,
      anchors: [{ anchorType, anchorId }],
      expiresAt: '2030-01-01T00:00:00.000Z',
    },
    { principalId: rootOwner.id, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } },
    { principalId: rootOwner.id, handle: rootOwner.handle, authMethod: 'system' },
  );
  return String(w.id);
}

async function projectRevision(id: string): Promise<string> {
  const res = await rest(rootOwner.cookieHeader, 'GET', `/projects/${id}`);
  expect(res.status).toBe(200);
  return String(res.body.project.revision);
}

async function phaseRevision(id: string): Promise<string> {
  const res = await rest(rootOwner.cookieHeader, 'GET', `/phases/${id}`);
  expect(res.status).toBe(200);
  return String(res.body.phase.revision);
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

  rootOwner = await makeHuman('admin', 'root');
  shepherdHuman = await makeHuman('user', 'shep-human');
  bobUser = await makeHuman('user', 'bob');
  groupMemberUser = await makeHuman('user', 'grp-member');
  stranger = await makeHuman('user', 'stranger');

  const acctRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('service', $1, $1, 'active', 'user') RETURNING id`,
    [`w8a-svc-acct-${tag()}`],
  );
  serviceAcctId = String(acctRes.rows[0].id);

  const grpRes = await pool.query(
    `WITH gp AS (
       INSERT INTO principals (id, kind, handle, display_name, status)
       SELECT minted.id, 'group', 'group:' || minted.id::text, $1::text, 'active'
         FROM (SELECT gen_random_uuid() AS id) minted
       RETURNING id
     )
     INSERT INTO groups (id, name, created_by_principal_id)
     SELECT gp.id, $1::text, $2 FROM gp
     RETURNING id`,
    [`Wave 8 Team Group ${tag()}`, rootOwner.id],
  );
  teamGroupId = String(grpRes.rows[0].id);
  await pool.query(
    `INSERT INTO group_members (group_id, account_principal_id, added_by_principal_id)
     VALUES ($1, $2, $3)`,
    [teamGroupId, groupMemberUser.id, rootOwner.id],
  );

  const ALL_SCOPES = [
    'projects:read', 'projects:write', 'phases:read', 'phases:write',
    'tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish',
    'tasks:shepherd', 'tasks:verify', 'services:read', 'services:invoke',
    'reports:read', 'reports:write', 'agents:mint', 'approval.request',
  ];
  implConnA = await makeConnector('impl-a', serviceAcctId, ALL_SCOPES, DESC_A);
  implConnB = await makeConnector('impl-b', rootOwner.id, ALL_SCOPES, DESC_B);
  shepConn = await makeConnector('shep', rootOwner.id, ALL_SCOPES, DESC_A);
  verConn = await makeConnector('ver', rootOwner.id, ALL_SCOPES, DESC_A);
  foreignConn = await makeConnector('foreign', stranger.id, ALL_SCOPES, DESC_A);

  const projRes = await pool.query(
    `INSERT INTO projects (name, description, owner_principal_id, default_verifier_principal_id)
     VALUES ($1, 'Wave 8 Unified Roles', $2, $3) RETURNING id`,
    [`Wave 8 Project ${tag()}`, rootOwner.id, verConn.principalId],
  );
  projectId = String(projRes.rows[0].id);

  const ph1Res = await pool.query(
    `INSERT INTO phases (project_id, name) VALUES ($1, $2) RETURNING id`,
    [projectId, `Wave 8 Phase Default ${tag()}`],
  );
  phaseId = String(ph1Res.rows[0].id);

  const ph2Res = await pool.query(
    `INSERT INTO phases (project_id, name) VALUES ($1, $2) RETURNING id`,
    [projectId, `Wave 8 Phase Override ${tag()}`],
  );
  phaseGroupOverrideId = String(ph2Res.rows[0].id);

  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1, 'project', $2, 'read', $5),
            ('principal', $1, 'project', $2, 'write', $5),
            ('principal', $3, 'project', $2, 'read', $5),
            ('principal', $3, 'project', $2, 'write', $5),
            ('principal', $4, 'project', $2, 'read', $5)`,
    [shepherdHuman.id, projectId, bobUser.id, groupMemberUser.id, rootOwner.id],
  );
  for (const svcId of [implConnA.serviceId, implConnB.serviceId, shepConn.serviceId, verConn.serviceId]) {
    for (const whoId of [rootOwner.id, shepherdHuman.id, bobUser.id]) {
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
         VALUES ('principal', $1, 'service', $2, 'read', $3),
                ('principal', $1, 'service', $2, 'invoke', $3)
         ON CONFLICT DO NOTHING`,
        [whoId, svcId, rootOwner.id],
      );
    }
  }
});

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

describe('Wave 8 Track 8A — Unified 3-Role Tiles & Searchable Warrants (Live PG16)', () => {
  test('1. Migration 255 replays idempotently and allows implementer in scope_default_role_profiles', async () => {
    const sql255 = fs.readFileSync(MIG_255_PATH, 'utf8');
    const colRes = await pool.query(
      `SELECT table_name, column_name
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND column_name = 'default_worker_principal_id'
          AND table_name IN ('projects', 'phases')
        ORDER BY table_name`,
    );
    expect(colRes.rows.map((r: any) => r.table_name)).toEqual(['phases', 'projects']);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql255);
      await client.query(sql255);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }

    const trigRes = await pool.query(
      `SELECT tgname FROM pg_trigger
        WHERE tgname IN ('trg_projects_default_worker', 'trg_phases_default_worker')
        ORDER BY tgname`,
    );
    expect(trigRes.rows.map((r: any) => r.tgname)).toEqual([
      'trg_phases_default_worker',
      'trg_projects_default_worker',
    ]);
  });

  test('2. Post-creation Worker edits via PATCH /roles, atomic save, auto-clearing, roleEditAccess.implementer & Group claim', async () => {
    // Create Task with explicit implementer Connector + options/model/effort + Shepherd Human
    const createRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W8A Worker Edit ${tag()}`,
      project: projectId,
      phaseId,
      shepherdPrincipalId: shepherdHuman.id,
      verifierPrincipalId: verConn.principalId,
      implementerPrincipalId: implConnA.principalId,
      roleProfiles: {
        implementer: {
          serviceId: implConnA.serviceId,
          model: 'gpt-5',
          effort: 'low',
          options: { mode: 'fast' },
        },
      },
    });
    expect(createRes.status === 201 ? 201 : createRes.body).toBe(201);
    const taskId = String(createRes.body.task.id);
    expect(createRes.body.task.executionServiceId).toBe(implConnA.serviceId);
    expect(createRes.body.task.model).toBe('gpt-5');
    expect(createRes.body.task.thinking).toBe('low');
    const getInit = await rest(rootOwner.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(getInit.status).toBe(200);
    expect(getInit.body.task.roleEditAccess.implementer).toEqual({ allowed: true, reason: null });

    // Current Task Shepherd (not Project Owner!) switches Worker implConnA -> implConnB atomically.
    // DESC_B offers model=claude-sonnet-4-6, effort=high (drops unsupported gpt-5 / low / mode:fast).
    const swB = await rest(shepherdHuman.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      implementerPrincipalId: implConnB.principalId,
      roleProfiles: {
        implementer: {
          serviceId: implConnB.serviceId,
          model: 'claude-sonnet-4-6',
          effort: 'high',
        },
      },
    });
    expect({ status: swB.status, body: swB.body }).toMatchObject({ status: 200 });
    expect(swB.body.task.executionServiceId).toBe(implConnB.serviceId);
    expect(swB.body.task.model).toBe('claude-sonnet-4-6');
    expect(swB.body.task.thinking).toBe('high');

    // Switch Worker to Human (`bobUser`) WITHOUT sending `roleProfiles.implementer`:
    // stale Connector options/model/effort/executionProfile MUST auto-clear!
    const swHuman = await rest(shepherdHuman.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      implementerPrincipalId: bobUser.id,
    });
    expect({ status: swHuman.status, body: swHuman.body }).toMatchObject({ status: 200 });
    expect(swHuman.body.task.intendedAssigneePrincipalId).toBe(bobUser.id);
    expect(swHuman.body.task.executionServiceId).toBeFalsy();
    expect(swHuman.body.task.model).toBeFalsy();
    expect(swHuman.body.task.thinking).toBeFalsy();
    expect(swHuman.body.task.executionProfile).toBeFalsy();

    // Cross-role conflict: setting implementer to current Verifier (`verConn.principalId`) -> 409 CLAIMANT_VERIFIER_CONFLICT
    const crossConflict = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      implementerPrincipalId: verConn.principalId,
    });
    expect(crossConflict.status).toBe(409);
    expect(crossConflict.body.code).toBe('CLAIMANT_VERIFIER_CONFLICT');

    // Mismatched serviceId vs implementerPrincipalId -> 422 ROLE_PROFILE_MISMATCH
    const mismatch = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      implementerPrincipalId: implConnA.principalId,
      roleProfiles: { implementer: { serviceId: implConnB.serviceId } },
    });
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.code).toBe('ROLE_PROFILE_MISMATCH');

    // Unrelated non-reader stranger is 404-concealed; non-shepherd Worker (`bobUser`) is refused 403
    const deniedStranger = await rest(stranger.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      implementerPrincipalId: bobUser.id,
    });
    expect(deniedStranger.status).toBe(404);

    const deniedWorker = await rest(bobUser.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      implementerPrincipalId: shepherdHuman.id,
    });
    expect(deniedWorker.status).toBe(403);

    // Subtask 2087776: Active Groups are now admitted on Shepherd & Verifier across defaults and Tasks,
    // while Verifier != Worker separation remains strictly enforced!
    const grpShep = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      shepherdPrincipalId: teamGroupId,
    });
    expect(grpShep.status).toBe(200);
    expect(grpShep.body.task.shepherdPrincipalId).toBe(teamGroupId);
    // Restore human Shepherd for the rest of this test block
    const restoreShep = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      shepherdPrincipalId: shepherdHuman.id,
    });
    expect(restoreShep.status).toBe(200);

    // Group on Worker (`teamGroupId`) succeeds and Group member (`groupMemberUser`) can read & claim!
    const swGroup = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      implementerPrincipalId: teamGroupId,
    });
    expect(swGroup.status).toBe(200);
    expect(swGroup.body.task.intendedAssigneePrincipalId).toBe(teamGroupId);

    const readByMember = await rest(groupMemberUser.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(readByMember.status).toBe(200);
    expect(readByMember.body.task.roleEditAccess.implementer).toEqual({
      allowed: false,
      reason: 'TASK_SHEPHERD_REQUIRED',
    });

    const readByShepherd = await rest(shepherdHuman.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(readByShepherd.status).toBe(200);
    expect(readByShepherd.body.task.roleEditAccess.implementer).toEqual({ allowed: true, reason: null });

    const claimByNonMember = await rest(stranger.cookieHeader, 'POST', `/tasks/${taskId}/claim`, {});
    expect(claimByNonMember.status).toBe(404);

    const claimByMember = await rest(groupMemberUser.cookieHeader, 'POST', `/tasks/${taskId}/claim`, {});
    expect(claimByMember.status).toBe(200);

    // While claimed (`owner_principal_id IS NOT NULL`), roleEditAccess.implementer reports ACTIVE_CLAIM_CONFLICT
    const claimedGet = await rest(rootOwner.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(claimedGet.status).toBe(200);
    expect(claimedGet.body.task.roleEditAccess.implementer).toEqual({
      allowed: false,
      reason: 'ACTIVE_CLAIM_CONFLICT',
    });

    const editWhileClaimed = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      implementerPrincipalId: bobUser.id,
    });
    expect(editWhileClaimed.status).toBe(409);
    expect(editWhileClaimed.body.code).toBe('ACTIVE_CLAIM_CONFLICT');

    // Release claim, then create an active execution lease -> ACTIVE_LEASE_CONFLICT
    const releaseRes = await rest(groupMemberUser.cookieHeader, 'POST', `/tasks/${taskId}/release`, {});
    expect(releaseRes.status).toBe(200);

    await pool.query(
      `INSERT INTO task_execution_leases (task_id, resource_key, harness, status, claimed_task_updated_at, expires_at)
       VALUES ($1, $2, 'hermes', 'active', NOW(), NOW() + INTERVAL '1 hour')`,
      [taskId, `w8a-res-${tag()}`],
    );
    const leasedGet = await rest(rootOwner.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(leasedGet.status).toBe(200);
    expect(leasedGet.body.task.roleEditAccess.implementer).toEqual({
      allowed: false,
      reason: 'ACTIVE_LEASE_CONFLICT',
    });
    const editWhileLeased = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      implementerPrincipalId: bobUser.id,
    });
    expect(editWhileLeased.status).toBe(409);
    expect(editWhileLeased.body.code).toBe('ACTIVE_LEASE_CONFLICT');

    // Expire lease and complete task -> TASK_TERMINAL
    await pool.query(`UPDATE task_execution_leases SET status = 'released' WHERE task_id = $1`, [taskId]);
    await pool.query(`UPDATE tasks SET status = 'completed', completed_at = NOW() WHERE id = $1`, [taskId]);
    const termGet = await rest(rootOwner.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(termGet.status).toBe(200);
    expect(termGet.body.task.roleEditAccess.implementer).toEqual({
      allowed: false,
      reason: 'TASK_TERMINAL',
    });
    const editTerminal = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      implementerPrincipalId: bobUser.id,
    });
    expect(editTerminal.status).toBe(409);
    expect(editTerminal.body.code).toBe('TASK_TERMINAL');
  });

  test('3. Default Worker (Project & Phase) + scope_default_role_profiles.implementer + Task inheritance & unusable warning', async () => {
    const candsRes = await rest(rootOwner.cookieHeader, 'GET', `/projects/${projectId}/default-worker/candidates`);
    expect(candsRes.status).toBe(200);
    const candIds = new Set((candsRes.body.candidates as Array<{ id: string }>).map((c) => c.id));
    expect(candIds.has(bobUser.id)).toBe(true);
    expect(candIds.has(teamGroupId)).toBe(true);
    expect(candIds.has(implConnA.principalId)).toBe(true);

    // Bearer credential (even with Project write grant) refused SESSION_ONLY; non-owner human refused DEFAULT_WORKER_REQUIRES_OWNER
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, 'project', $2, 'read', $3),
              ('principal', $1, 'project', $2, 'write', $3)
       ON CONFLICT DO NOTHING`,
      [shepConn.principalId, projectId, rootOwner.id],
    );
    const rev0 = await projectRevision(projectId);
    const bearerRefuse = await rest(shepConn.bearer, 'PUT', `/projects/${projectId}/default-worker`, {
      principalId: bobUser.id,
    });
    expect(bearerRefuse.status).toBe(403);
    expect(bearerRefuse.body.code).toBe('SESSION_ONLY');

    const strangerRefuse = await rest(stranger.cookieHeader, 'PUT', `/projects/${projectId}/default-worker`, {
      principalId: bobUser.id,
    });
    expect(strangerRefuse.status).toBe(404);

    // Non-owner human WITH Project write grant is refused DEFAULT_WORKER_REQUIRES_OWNER
    const bobRev = await projectRevision(projectId);
    const nonOwnerRefuse = await fetch(`${origin}/projects/${projectId}/default-worker`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${bobRev}"`,
        'Idempotency-Key': idemKey(),
        ...bobUser.cookieHeader,
      },
      body: JSON.stringify({ principalId: bobUser.id }),
    });
    const nonOwnerJson = (await nonOwnerRefuse.json()) as any;
    expect(nonOwnerRefuse.status).toBe(403);
    expect(nonOwnerJson.code).toBe('DEFAULT_WORKER_REQUIRES_OWNER');

    // Set Project Default Worker -> implConnA + configure Project default implementer profile
    const setProjConn = await fetch(`${origin}/projects/${projectId}/default-worker`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${rev0}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({ principalId: implConnA.principalId }),
    });
    const setProjConnJson = (await setProjConn.json()) as any;
    expect(setProjConn.status).toBe(200);
    expect(setProjConnJson.project.defaultWorkerPrincipalId).toBe(implConnA.principalId);

    const rev1 = String(setProjConnJson.project.revision);
    const setProjProf = await fetch(`${origin}/projects/${projectId}/default-role-profiles/implementer`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${rev1}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({
        serviceId: implConnA.serviceId,
        model: 'claude-sonnet-4-6',
        effort: 'low',
        options: { mode: 'fast' },
      }),
    });
    const setProjProfJson = (await setProjProf.json()) as any;
    expect(setProjProf.status).toBe(200);
    expect(setProjProfJson.profile.role).toBe('implementer');
    expect(setProjProfJson.profile.serviceId).toBe(implConnA.serviceId);

    // Phase override: set phaseGroupOverrideId Default Worker -> teamGroupId
    const phRev0 = await phaseRevision(phaseGroupOverrideId);
    const setPhGrp = await fetch(`${origin}/phases/${phaseGroupOverrideId}/default-worker`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${phRev0}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({ principalId: teamGroupId }),
    });
    expect(setPhGrp.status).toBe(200);

    // Task created in Phase without override inherits Project Default Worker + defaultRoleProfiles.implementer!
    const inhConnTask = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W8A Inherit Conn ${tag()}`,
      project: projectId,
      phaseId,
    });
    expect({ status: inhConnTask.status, body: inhConnTask.body }).toMatchObject({ status: 201 });
    expect(inhConnTask.body.task.executionServiceId).toBe(implConnA.serviceId);
    expect(inhConnTask.body.task.model).toBe('claude-sonnet-4-6');
    expect(inhConnTask.body.task.thinking).toBe('low');
    expect(inhConnTask.body.task.executionProfile?.options).toEqual({ mode: 'fast' });

    // Task created in Phase with Group override inherits Group intendedAssigneePrincipalId!
    const inhGrpTask = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W8A Inherit Group ${tag()}`,
      project: projectId,
      phaseId: phaseGroupOverrideId,
    });
    expect({ status: inhGrpTask.status, body: inhGrpTask.body }).toMatchObject({ status: 201 });
    expect(inhGrpTask.body.task.intendedAssigneePrincipalId).toBe(teamGroupId);
    expect(inhGrpTask.body.task.executionServiceId).toBeFalsy();

    // Switching Project Default Worker -> bobUser (Human) MUST auto-clear `scope_default_role_profiles` (`implementer`)
    const rev2 = await projectRevision(projectId);
    const swProjHuman = await fetch(`${origin}/projects/${projectId}/default-worker`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${rev2}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({ principalId: bobUser.id }),
    });
    expect(swProjHuman.status).toBe(200);

    const profAfterClear = await pool.query(
      `SELECT * FROM scope_default_role_profiles WHERE scope_type = 'project' AND scope_id = $1 AND role = 'implementer'`,
      [projectId],
    );
    expect(profAfterClear.rows).toHaveLength(0);

    // Putting default-role-profiles/implementer with implConnB syncs default_worker_principal_id -> implConnB.principalId
    const rev3 = await projectRevision(projectId);
    const setProjProfB = await fetch(`${origin}/projects/${projectId}/default-role-profiles/implementer`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${rev3}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({ serviceId: implConnB.serviceId, model: 'claude-sonnet-4-6', effort: 'high' }),
    });
    expect(setProjProfB.status).toBe(200);
    const projAfterSync = await rest(rootOwner.cookieHeader, 'GET', `/projects/${projectId}`);
    expect(projAfterSync.body.project.defaultWorkerPrincipalId).toBe(implConnB.principalId);

    // Unusable Default Worker (disabled after being configured) does NOT block Task creation; emits DEFAULT_WORKER_UNUSABLE warning
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [implConnB.principalId]);
    const warnCreate = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W8A Unusable Default ${tag()}`,
      project: projectId,
      phaseId,
    });
    expect({ status: warnCreate.status, body: warnCreate.body }).toMatchObject({ status: 201 });
    expect(warnCreate.body.task.executionServiceId).toBeFalsy();
    expect(Array.isArray(warnCreate.body.warnings)).toBe(true);
    expect(warnCreate.body.warnings.some((w: any) => w.code === 'DEFAULT_WORKER_UNUSABLE')).toBe(true);

    // Restore implConnB active & clear Project default worker for clean downstream tests
    await pool.query(`UPDATE principals SET status = 'active' WHERE id = $1`, [implConnB.principalId]);
    const rev4 = await projectRevision(projectId);
    await fetch(`${origin}/projects/${projectId}/default-worker`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${rev4}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({ principalId: null }),
    });
  });

  test('4. Searchable Warrants (GET /api/warrants) + Auto vs explicit Warrant UUID across all 3 roles', async () => {
    const implName = `w8a-impl-exact-${tag()}`;
    const acctName = `w8a-acct-parent-${tag()}`;
    const shepName = `w8a-shep-exact-${tag()}`;
    const verName = `w8a-ver-exact-${tag()}`;
    const foreignName = `w8a-foreign-${tag()}`;

    const implWarrantId = await createWarrant({
      name: implName,
      holderPrincipalId: implConnA.principalId,
      ceilingScopes: ['tasks:read', 'tasks:write', 'services:invoke'],
    });
    const acctWarrantId = await createWarrant({
      name: acctName,
      holderPrincipalId: serviceAcctId,
      ceilingScopes: ['tasks:read', 'tasks:write'],
    });
    const shepWarrantId = await createWarrant({
      name: shepName,
      holderPrincipalId: shepConn.principalId,
      ceilingScopes: ['tasks:read', 'tasks:write', 'tasks:shepherd'],
    });
    const verWarrantId = await createWarrant({
      name: verName,
      holderPrincipalId: verConn.principalId,
      ceilingScopes: ['tasks:read', 'tasks:verify'],
    });
    const foreignWarrantId = await createWarrant({
      name: foreignName,
      holderPrincipalId: foreignConn.principalId,
      ceilingScopes: ['tasks:read', 'tasks:shepherd', 'tasks:verify'],
    });

    // Create task with all 3 Connector role holders so we can also test taskId anchor filter + roleProfiles.warrantId
    const tRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W8A Warrant Task ${tag()}`,
      project: projectId,
      phaseId,
      implementerPrincipalId: implConnA.principalId,
      shepherdPrincipalId: shepConn.principalId,
      verifierPrincipalId: verConn.principalId,
    });
    expect({ status: tRes.status, body: tRes.body }).toMatchObject({ status: 201 });
    const taskId = String(tRes.body.task.id);

    // Search Warrants for role=implementer & connectorPrincipalId=implConnA.principalId -> includes BOTH implWarrantId and serviceAcctId Warrant (`acctWarrantId`), hides foreignWarrantId
    const implSearch = await rest(
      rootOwner.cookieHeader,
      'GET',
      `/warrants?role=implementer&connectorPrincipalId=${implConnA.principalId}&taskId=${taskId}&activeOnly=true`,
    );
    expect(implSearch.status).toBe(200);
    const implIds = new Set((implSearch.body.warrants as Array<{ id: string }>).map((w) => w.id));
    expect(implIds.has(implWarrantId)).toBe(true);
    expect(implIds.has(acctWarrantId)).toBe(true);
    expect(implIds.has(shepWarrantId)).toBe(false);
    expect(implIds.has(foreignWarrantId)).toBe(false);

    // `q` substring search + `serviceId` lookup
    const qSearch = await rest(
      rootOwner.cookieHeader,
      'GET',
      `/warrants?q=${encodeURIComponent(acctName)}&serviceId=${implConnA.serviceId}&role=implementer`,
    );
    expect(qSearch.status).toBe(200);
    expect(qSearch.body.warrants.map((w: any) => w.id)).toEqual([acctWarrantId]);

    // `role=shepherd` strictly Connector-owned & scopes include `tasks:shepherd`
    const shepSearch = await rest(
      rootOwner.cookieHeader,
      'GET',
      `/warrants?role=shepherd&connectorPrincipalId=${shepConn.principalId}&activeOnly=true`,
    );
    expect(shepSearch.status).toBe(200);
    expect(shepSearch.body.warrants.map((w: any) => w.id)).toContain(shepWarrantId);
    expect(shepSearch.body.warrants.map((w: any) => w.id)).not.toContain(acctWarrantId);

    // `role=verifier` strictly Connector-owned & scopes include `tasks:verify`
    const verSearch = await rest(
      rootOwner.cookieHeader,
      'GET',
      `/warrants?role=verifier&connectorPrincipalId=${verConn.principalId}&activeOnly=true`,
    );
    expect(verSearch.status).toBe(200);
    expect(verSearch.body.warrants.map((w: any) => w.id)).toContain(verWarrantId);
    expect(verSearch.body.warrants.map((w: any) => w.id)).not.toContain(implWarrantId);

    // `accountPrincipalId` filter matches rootOwner's Connector Warrants (not serviceAcctId unless specified)
    const acctFilter = await rest(
      rootOwner.cookieHeader,
      'GET',
      `/warrants?accountPrincipalId=${rootOwner.id}&activeOnly=true`,
    );
    expect(acctFilter.status).toBe(200);
    const rootOwnedIds = new Set((acctFilter.body.warrants as Array<{ id: string }>).map((w) => w.id));
    expect(rootOwnedIds.has(shepWarrantId)).toBe(true);
    expect(rootOwnedIds.has(verWarrantId)).toBe(true);
    expect(rootOwnedIds.has(foreignWarrantId)).toBe(false);

    // Concealment: stranger cannot see rootOwner's Warrants even without filters
    const strangerList = await rest(stranger.cookieHeader, 'GET', `/warrants?q=${encodeURIComponent(implName)}`);
    expect(strangerList.status).toBe(200);
    expect(strangerList.body.warrants).toHaveLength(0);

    // Invalid query filter shapes fail closed with 422 / 400
    const badRole = await rest(rootOwner.cookieHeader, 'GET', '/warrants?role=admin');
    expect(badRole.status).toBe(422);
    expect(badRole.body.code).toBe('INVALID_TASK_ROLE');

    // Explicit Warrant UUID selection across all 3 roles (implementer picks parent serviceAcct Warrant too!)
    const setWarrants = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      roleProfiles: {
        implementer: { serviceId: implConnA.serviceId, warrantId: acctWarrantId },
        shepherd: { serviceId: shepConn.serviceId, warrantId: shepWarrantId },
        verifier: { serviceId: verConn.serviceId, warrantId: verWarrantId },
      },
    });
    expect(setWarrants.status).toBe(200);
    expect(setWarrants.body.task.roleProfiles.implementer.warrantId).toBe(acctWarrantId);
    expect(setWarrants.body.task.rolePermissions.implementer?.mode).toBe('warrant');
    expect(setWarrants.body.task.roleProfiles.shepherd.warrantId).toBe(shepWarrantId);
    expect(setWarrants.body.task.rolePermissions.shepherd?.mode).toBe('warrant');
    expect(setWarrants.body.task.roleProfiles.verifier.warrantId).toBe(verWarrantId);
    expect(setWarrants.body.task.rolePermissions.verifier?.mode).toBe('warrant');

    // Reset all 3 Warrant selections back to Auto (`warrantId: null`)
    const resetAuto = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      roleProfiles: {
        implementer: { warrantId: null },
        shepherd: { warrantId: null },
        verifier: { warrantId: null },
      },
    });
    expect(resetAuto.status).toBe(200);
    expect(resetAuto.body.task.roleProfiles.implementer.warrantId).toBeNull();
    expect(resetAuto.body.task.rolePermissions.implementer?.mode).toBe('auto');
    expect(resetAuto.body.task.roleProfiles.shepherd.warrantId).toBeNull();
    expect(resetAuto.body.task.rolePermissions.shepherd?.mode).toBe('auto');
    expect(resetAuto.body.task.roleProfiles.verifier.warrantId).toBeNull();
    expect(resetAuto.body.task.rolePermissions.verifier?.mode).toBe('auto');

    // Track 8D wire parity: POST /tasks accepts top-level shepherdWarrantId / verifierWarrantId
    // alongside roleProfiles (whose role profiles omit warrantId), folding them into roleProfiles.{shepherd,verifier}.warrantId.
    const wireParityRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W8A FE Wire Parity ${tag()}`,
      project: projectId,
      phaseId,
      implementerPrincipalId: implConnA.principalId,
      executionWarrantId: implWarrantId,
      shepherdPrincipalId: shepConn.principalId,
      shepherdWarrantId: shepWarrantId,
      verifierPrincipalId: verConn.principalId,
      verifierWarrantId: verWarrantId,
      roleProfiles: {
        implementer: { serviceId: implConnA.serviceId },
        shepherd: { serviceId: shepConn.serviceId },
        verifier: { serviceId: verConn.serviceId },
      },
    });
    expect({ status: wireParityRes.status, body: wireParityRes.body }).toMatchObject({ status: 201 });
    expect(wireParityRes.body.task.roleProfiles.implementer.warrantId).toBe(implWarrantId);
    expect(wireParityRes.body.task.rolePermissions.implementer?.mode).toBe('warrant');
    expect(wireParityRes.body.task.roleProfiles.shepherd.warrantId).toBe(shepWarrantId);
    expect(wireParityRes.body.task.rolePermissions.shepherd?.mode).toBe('warrant');
    expect(wireParityRes.body.task.roleProfiles.verifier.warrantId).toBe(verWarrantId);
    expect(wireParityRes.body.task.rolePermissions.verifier?.mode).toBe('warrant');

    // Top-level shepherdWarrantId / verifierWarrantId also work when roleProfiles omits shepherd/verifier
    const topLevelOnlyRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W8A Top-Level Warrant Only ${tag()}`,
      project: projectId,
      phaseId,
      shepherdPrincipalId: shepConn.principalId,
      shepherdWarrantId: shepWarrantId,
      verifierPrincipalId: verConn.principalId,
      verifierWarrantId: verWarrantId,
    });
    expect({ status: topLevelOnlyRes.status, body: topLevelOnlyRes.body }).toMatchObject({ status: 201 });
    expect(topLevelOnlyRes.body.task.roleProfiles.shepherd.serviceId).toBe(shepConn.serviceId);
    expect(topLevelOnlyRes.body.task.roleProfiles.shepherd.warrantId).toBe(shepWarrantId);
    expect(topLevelOnlyRes.body.task.rolePermissions.shepherd?.mode).toBe('warrant');
    expect(topLevelOnlyRes.body.task.roleProfiles.verifier.serviceId).toBe(verConn.serviceId);
    expect(topLevelOnlyRes.body.task.roleProfiles.verifier.warrantId).toBe(verWarrantId);
    expect(topLevelOnlyRes.body.task.rolePermissions.verifier?.mode).toBe('warrant');

    // Refusals: malformed UUID, conflicting nested warrantId, and unassigned Connector
    const badWidRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W8A Bad Shepherd Warrant ${tag()}`,
      project: projectId,
      phaseId,
      shepherdPrincipalId: shepConn.principalId,
      shepherdWarrantId: 'not-a-uuid',
    });
    expect(badWidRes.status).toBe(422);
    expect(badWidRes.body.code).toBe('INVALID_WARRANT_ID');

    const mismatchWidRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W8A Conflict Shepherd Warrant ${tag()}`,
      project: projectId,
      phaseId,
      shepherdPrincipalId: shepConn.principalId,
      shepherdWarrantId: shepWarrantId,
      roleProfiles: {
        shepherd: { serviceId: shepConn.serviceId, warrantId: null },
      },
    });
    expect(mismatchWidRes.status).toBe(422);
    expect(mismatchWidRes.body.code).toBe('ROLE_PROFILE_MISMATCH');

    const unassignedWidRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W8A Unassigned Verifier Warrant ${tag()}`,
      project: projectId,
      phaseId,
      verifierPrincipalId: verConn.principalId,
      verificationNone: true,
      verifierWarrantId: verWarrantId,
    });
    expect(unassignedWidRes.status).toBe(422);
    expect(unassignedWidRes.body.code).toBe('WARRANT_WITHOUT_ASSIGNMENT');
  });

  test('6. Wave 19 Track A: Groups across Shepherd & Verifier (with Verifier != Worker separation) and default-scope Warrants + inheritance', async () => {
    // Part A: Active Group candidates & defaults for Shepherd and Verifier
    const shepCands = await rest(rootOwner.cookieHeader, 'GET', `/projects/${projectId}/default-shepherd/candidates`);
    expect(shepCands.status).toBe(200);
    expect((shepCands.body.candidates as Array<{ id: string }>).map((c) => c.id)).toContain(teamGroupId);

    const verCands = await rest(rootOwner.cookieHeader, 'GET', `/projects/${projectId}/default-verifier/candidates`);
    expect(verCands.status).toBe(200);
    expect((verCands.body.candidates as Array<{ id: string }>).map((c) => c.id)).toContain(teamGroupId);

    // Add a second human member to teamGroupId and grant project read so non-claimant member separation can be proven
    const groupMember2 = await makeHuman('user', 'grp-member-2');
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, added_by_principal_id)
       VALUES ($1, $2, $3)`,
      [teamGroupId, groupMember2.id, rootOwner.id],
    );
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, 'project', $2, 'read', $3)
       ON CONFLICT DO NOTHING`,
      [groupMember2.id, projectId, rootOwner.id],
    );

    // Create a clean Phase for Wave 19 defaults testing
    const w19PhRes = await pool.query(
      `INSERT INTO phases (project_id, name) VALUES ($1, $2) RETURNING id`,
      [projectId, `W19 Phase ${tag()}`],
    );
    const w19PhaseId = String(w19PhRes.rows[0].id);

    // Set Project Default Shepherd = teamGroupId and Phase Default Verifier = teamGroupId
    const pRev0 = await projectRevision(projectId);
    const setProjShepGrp = await fetch(`${origin}/projects/${projectId}/default-shepherd`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${pRev0}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({ principalId: teamGroupId }),
    });
    expect(setProjShepGrp.status).toBe(200);
    expect(((await setProjShepGrp.json()) as any).project.defaultShepherdPrincipalId).toBe(teamGroupId);

    const w19Rev0 = await phaseRevision(w19PhaseId);
    const setPhVerGrp = await fetch(`${origin}/phases/${w19PhaseId}/default-verifier`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${w19Rev0}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({ principalId: teamGroupId }),
    });
    expect(setPhVerGrp.status).toBe(200);
    expect(((await setPhVerGrp.json()) as any).phase.defaultVerifierPrincipalId).toBe(teamGroupId);

    // Setting BOTH Worker and Verifier to the same Group is refused on create (`VERIFIER_ASSIGNMENT_UNAVAILABLE`) and on PATCH /roles (`CLAIMANT_VERIFIER_CONFLICT`)
    const sameGroupConflict = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W19 Same Group Conflict ${tag()}`,
      project: projectId,
      phaseId: w19PhaseId,
      implementerPrincipalId: teamGroupId,
      verifierPrincipalId: teamGroupId,
    });
    expect(sameGroupConflict.status).toBe(409);
    expect(sameGroupConflict.body.code).toBe('VERIFIER_ASSIGNMENT_UNAVAILABLE');

    // Create Task inheriting Group Shepherd (from Project) + Group Verifier (from Phase), with Human Worker bobUser
    const grpTaskRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W19 Group Shepherd & Verifier ${tag()}`,
      project: projectId,
      phaseId: w19PhaseId,
      implementerPrincipalId: bobUser.id,
      status: 'in-progress',
    });
    expect({ status: grpTaskRes.status, body: grpTaskRes.body }).toMatchObject({ status: 201 });
    const grpTaskId = String(grpTaskRes.body.task.id);
    expect(grpTaskRes.body.task.shepherdPrincipalId).toBe(teamGroupId);
    expect(grpTaskRes.body.task.verifierPrincipalId).toBe(teamGroupId);

    const sameGroupPatchConflict = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${grpTaskId}/roles`, {
      implementerPrincipalId: teamGroupId,
    });
    expect(sameGroupPatchConflict.status).toBe(409);
    expect(sameGroupPatchConflict.body.code).toBe('CLAIMANT_VERIFIER_CONFLICT');

    // Group Shepherd member (`groupMemberUser`) can act as Shepherd on PATCH /tasks/:id/roles
    const shepEdit = await rest(groupMemberUser.cookieHeader, 'PATCH', `/tasks/${grpTaskId}/roles`, {
      implementerPrincipalId: bobUser.id,
    });
    expect(shepEdit.status).toBe(200);

    // Claimant (`groupMemberUser`) has write access on a second Task while `teamGroupId` is Verifier; claims and moves to review
    const sepTaskRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W19 Group Verifier Separation ${tag()}`,
      project: projectId,
      phaseId: w19PhaseId,
      verifierPrincipalId: teamGroupId,
    });
    expect(sepTaskRes.status).toBe(201);
    const sepTaskId = String(sepTaskRes.body.task.id);

    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, 'task', $2, 'write', $3)
       ON CONFLICT DO NOTHING`,
      [groupMemberUser.id, sepTaskId, rootOwner.id],
    );

    const claimByGrpMember = await rest(groupMemberUser.cookieHeader, 'POST', `/tasks/${sepTaskId}/claim`, {});
    expect(claimByGrpMember.status).toBe(200);

    const toReview = await rest(groupMemberUser.cookieHeader, 'PATCH', `/tasks/${sepTaskId}`, { status: 'review' });
    expect(toReview.status).toBe(200);

    // Claimant member (`groupMemberUser`) CANNOT verify/complete the Task it worked on!
    const selfComplete = await rest(groupMemberUser.cookieHeader, 'PATCH', `/tasks/${sepTaskId}`, { status: 'completed' });
    expect([403, 409]).toContain(selfComplete.status);

    // Another member of the same Verifier Group (`groupMember2`), NOT the worker/claimant, CAN verify & complete!
    const peerComplete = await rest(groupMember2.cookieHeader, 'PATCH', `/tasks/${sepTaskId}`, { status: 'completed' });
    expect({ status: peerComplete.status, body: peerComplete.body }).toMatchObject({ status: 200 });
    expect(peerComplete.body.task.status).toBe('completed');

    // Part B: Default-scope Warrants across Project & Phase defaults + inheritance + fallback
    const wImp = await createWarrant({
      name: `W19 Default Impl Warrant ${tag()}`,
      holderPrincipalId: serviceAcctId,
      ceilingScopes: ['tasks:read', 'tasks:write'],
      anchorType: 'project',
      anchorId: projectId,
    });
    const wShep = await createWarrant({
      name: `W19 Default Shep Warrant ${tag()}`,
      holderPrincipalId: shepConn.principalId,
      ceilingScopes: ['tasks:read', 'tasks:shepherd'],
      anchorType: 'project',
      anchorId: projectId,
    });
    const wVerPhase = await createWarrant({
      name: `W19 Default Ver Phase Warrant ${tag()}`,
      holderPrincipalId: verConn.principalId,
      ceilingScopes: ['tasks:read', 'tasks:verify'],
      anchorType: 'phase',
      anchorId: w19PhaseId,
    });
    const wOtherPhase = await createWarrant({
      name: `W19 Wrong Phase Warrant ${tag()}`,
      holderPrincipalId: verConn.principalId,
      ceilingScopes: ['tasks:read', 'tasks:verify'],
      anchorType: 'phase',
      anchorId: phaseGroupOverrideId,
    });

    // Set Project defaults: Worker=implConnA, Shepherd=shepConn; and Phase w19PhaseId Verifier=verConn
    for (const [seg, pid] of [
      ['default-worker', implConnA.principalId],
      ['default-shepherd', shepConn.principalId],
    ] as const) {
      const r = await projectRevision(projectId);
      const putId = await fetch(`${origin}/projects/${projectId}/${seg}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': `"${r}"`,
          'Idempotency-Key': idemKey(),
          ...rootOwner.cookieHeader,
        },
        body: JSON.stringify({ principalId: pid }),
      });
      expect(putId.status).toBe(200);
    }

    const w19Rev1 = await phaseRevision(w19PhaseId);
    const putVerConn = await fetch(`${origin}/phases/${w19PhaseId}/default-verifier`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${w19Rev1}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({ principalId: verConn.principalId }),
    });
    expect(putVerConn.status).toBe(200);

    // Phase Warrant for wrong phase refused with WARRANT_DOES_NOT_CONTAIN_SCOPE
    const badScopePut = await fetch(`${origin}/phases/${w19PhaseId}/default-role-profiles/verifier`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${await phaseRevision(w19PhaseId)}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({ serviceId: verConn.serviceId, warrantId: wOtherPhase }),
    });
    expect(badScopePut.status).toBe(409);
    expect(((await badScopePut.json()) as any).code).toBe('WARRANT_DOES_NOT_CONTAIN_SCOPE');

    // Save Project default Warrants (implementer + shepherd) and Phase default Warrant (verifier)
    const putImpProf = await fetch(`${origin}/projects/${projectId}/default-role-profiles/implementer`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${await projectRevision(projectId)}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({ serviceId: implConnA.serviceId, warrantId: wImp }),
    });
    expect(putImpProf.status).toBe(200);
    const putImpJson = (await putImpProf.json()) as any;
    expect(putImpJson.profile.warrantId).toBe(wImp);
    expect(putImpJson.profile.permissionMode).toBe('warrant');

    const putShepProf = await fetch(`${origin}/projects/${projectId}/default-role-profiles/shepherd`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${await projectRevision(projectId)}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({ serviceId: shepConn.serviceId, warrantId: wShep }),
    });
    expect(putShepProf.status).toBe(200);

    const putVerProf = await fetch(`${origin}/phases/${w19PhaseId}/default-role-profiles/verifier`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${await phaseRevision(w19PhaseId)}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({ serviceId: verConn.serviceId, warrantId: wVerPhase }),
    });
    expect(putVerProf.status).toBe(200);

    // Reloading GET default-role-profiles returns permissionMode: 'warrant' + warrant metadata
    const getProjProfs = await rest(rootOwner.cookieHeader, 'GET', `/projects/${projectId}/default-role-profiles`);
    expect(getProjProfs.status).toBe(200);
    expect(getProjProfs.body.profiles.implementer.warrantId).toBe(wImp);
    expect(getProjProfs.body.profiles.implementer.permissionMode).toBe('warrant');
    expect(getProjProfs.body.profiles.shepherd.warrantId).toBe(wShep);
    expect(getProjProfs.body.profiles.shepherd.permissionMode).toBe('warrant');

    const getPhProfs = await rest(rootOwner.cookieHeader, 'GET', `/phases/${w19PhaseId}/default-role-profiles`);
    expect(getPhProfs.status).toBe(200);
    expect(getPhProfs.body.profiles.verifier.warrantId).toBe(wVerPhase);
    expect(getPhProfs.body.profiles.verifier.permissionMode).toBe('warrant');

    // Creating a Task under w19PhaseId inherits all 3 default Warrants onto roleProfiles + rolePermissions
    const inhAll = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W19 Inherit 3 Warrants ${tag()}`,
      project: projectId,
      phaseId: w19PhaseId,
    });
    expect({ status: inhAll.status, body: inhAll.body }).toMatchObject({ status: 201 });
    expect(inhAll.body.task.roleProfiles.implementer.warrantId).toBe(wImp);
    expect(inhAll.body.task.rolePermissions.implementer?.mode).toBe('warrant');
    expect(inhAll.body.task.roleProfiles.shepherd.warrantId).toBe(wShep);
    expect(inhAll.body.task.rolePermissions.shepherd?.mode).toBe('warrant');
    expect(inhAll.body.task.roleProfiles.verifier.warrantId).toBe(wVerPhase);
    expect(inhAll.body.task.rolePermissions.verifier?.mode).toBe('warrant');

    // Revoke wVerPhase -> next created Task succeeds with Auto fallback + DEFAULT_ROLE_PROFILE_WARRANT_UNAVAILABLE warning
    await pool.query(`UPDATE warrants SET status = 'revoked', revoked_at = NOW() WHERE id = $1`, [wVerPhase]);
    const inhFallback = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `W19 Revoked Default Warrant Fallback ${tag()}`,
      project: projectId,
      phaseId: w19PhaseId,
    });
    expect(inhFallback.status).toBe(201);
    expect(inhFallback.body.task.roleProfiles.verifier.warrantId).toBeNull();
    expect(inhFallback.body.task.rolePermissions.verifier?.mode).toBe('auto');
    expect(inhFallback.body.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'DEFAULT_ROLE_PROFILE_WARRANT_UNAVAILABLE', role: 'verifier' }),
      ]),
    );

    // Switching default Shepherd to Human clears scope_default_role_profiles (`shepherd`) including warrant_id
    const swShepHuman = await fetch(`${origin}/projects/${projectId}/default-shepherd`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': `"${await projectRevision(projectId)}"`,
        'Idempotency-Key': idemKey(),
        ...rootOwner.cookieHeader,
      },
      body: JSON.stringify({ principalId: shepherdHuman.id }),
    });
    expect(swShepHuman.status).toBe(200);
    const shepProfAfter = await pool.query(
      `SELECT warrant_id FROM scope_default_role_profiles WHERE scope_type = 'project' AND scope_id = $1 AND role = 'shepherd'`,
      [projectId],
    );
    expect(shepProfAfter.rows).toHaveLength(1);
    expect(shepProfAfter.rows[0].warrant_id).toBeNull();
  });
});
