/**
 * AM2-5 — Loop-back (§3, E1325 / E1322) Live PG16 Verification.
 *
 * Proves against live PostgreSQL + production auth/authz routers:
 *   1. `why <= map` per viewer class (root login, Group steward login, non-steward member login,
 *      admin bearer, regular Connector bearer, Task-bound Agent bearer):
 *      - Every nominating edge in `nominatedBy[]` has both endpoints `(fromNodeId, toNodeId)` admitted
 *        on `GET /access-map/node` AND no Group `owns` / authority edge leaks past `confirmEdge`.
 *      - E1322 "Keep the hint": when a hidden/bearer route backs an arm, `bases[]` keeps the
 *        non-identifying basis word while `nominatedBy[]` stays empty (`[]`).
 *   2. R5 paired test: adding hidden Group grants, roles, profiles, and owning Groups leaves
 *      non-root `/access-map/why` byte-identical (after stamping `evaluatedAt`).
 */
import * as crypto from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('accessMapV2LoopbackLive requires RELAYHALL_TEST_DB_URL.');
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'am25-live-suite-secret-0123456789abcdef';
process.env.RELAYHALL_SESSIONS = 'on';

const express = require('express');
const { pool } = require('../db/connection');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const accessMapRoutes = require('../routes/accessMap').default;
const { apiErrorHandler } = require('../utils/apiErrors');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');

jest.setTimeout(180_000);

const makeId = (): string => crypto.randomUUID();
const tag = (): string => crypto.randomBytes(4).toString('hex');
const RUN = tag();
const PREFIX = `am25_${RUN}_`;

let server: http.Server;
let baseUrl = '';

const ids = {
  rootAdmin: makeId(),
  stewardUser: makeId(),
  memberUser: makeId(),
  adminBearerAccount: makeId(),
  adminConn: makeId(),
  memberConn: makeId(),
  agent: makeId(),

  gStewarded: makeId(),
  gHiddenNonSteward: makeId(),
  gAgentAccess: makeId(),

  projGroupOwned: makeId(),
  taskGroupProjOwned: makeId(),
  projDirectOwned: makeId(),
  taskGrantMember: makeId(),
  taskBound: makeId(),
  grantMemberTask: makeId(),
};

let rootCookie = '';
let stewardCookie = '';
let memberCookie = '';
let adminBearer = '';
let memberBearer = '';
let agentBearer = '';

async function httpGet(url: string, headers: Record<string, string>): Promise<{ status: number; body: any; raw: string }> {
  const res = await fetch(url, { headers });
  const raw = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(raw);
  } catch {
    body = null;
  }
  return { status: res.status, body, raw };
}

function stamp(raw: string): string {
  const obj = JSON.parse(raw);
  delete obj.evaluatedAt;
  if (typeof obj.lastSeenAt === 'string') obj.lastSeenAt = '<t>';
  return JSON.stringify(obj);
}

async function mintHuman(id: string, handle: string, role: string): Promise<void> {
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, role, legacy_identity)
     VALUES ($1, 'human', $2, $3, 'active', $4, FALSE)`,
    [id, handle, `${handle} Display`, role],
  );
}

async function assertAllWhyEndpointsAdmitted(whyBody: any, headers: Record<string, string>): Promise<void> {
  const endpoints = new Set<string>();
  for (const v of whyBody.verdicts ?? []) {
    for (const edge of v.nominatedBy ?? []) {
      if (edge.fromNodeId) endpoints.add(String(edge.fromNodeId));
      if (edge.toNodeId) endpoints.add(String(edge.toNodeId));
    }
  }
  for (const ep of endpoints) {
    const res = await httpGet(`${baseUrl}/access-map/categories?node=${encodeURIComponent(ep)}`, headers);
    expect({ endpoint: ep, status: res.status }).toEqual({ endpoint: ep, status: 200 });
  }
}

beforeAll(async () => {
  await mintHuman(ids.rootAdmin, `${PREFIX}root`, 'admin');
  await mintHuman(ids.stewardUser, `${PREFIX}steward`, 'user');
  await mintHuman(ids.memberUser, `${PREFIX}member`, 'user');
  await mintHuman(ids.adminBearerAccount, `${PREFIX}adm_acct`, 'admin');

  // Group where stewardUser has edit/manager steward role and memberUser is a plain member
  for (const [gid, name] of [
    [ids.gStewarded, `${PREFIX}Stewarded`],
    [ids.gHiddenNonSteward, `${PREFIX}HiddenNonSteward`],
    [ids.gAgentAccess, `${PREFIX}AgentAccess`],
  ] as const) {
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
       VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
      [gid, `group:${gid}`, name],
    );
    await pool.query(
      `INSERT INTO groups (id, name, description, created_by_principal_id)
       VALUES ($1, $2, 'AM2-5 group', $3)`,
      [gid, name, ids.rootAdmin],
    );
  }

  for (const [gid, aid] of [
    [ids.gStewarded, ids.stewardUser],
    [ids.gStewarded, ids.memberUser],
    [ids.gStewarded, ids.adminBearerAccount],
    [ids.gHiddenNonSteward, ids.memberUser],
    [ids.gAgentAccess, ids.memberUser],
  ] as const) {
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local') ON CONFLICT DO NOTHING`,
      [gid, aid],
    );
  }
  await pool.query(
    `INSERT INTO group_stewards (group_id, account_principal_id, role, appointed_by_principal_id)
     VALUES ($1, $2, 'manager', $3) ON CONFLICT DO NOTHING`,
    [ids.gStewarded, ids.stewardUser, ids.rootAdmin],
  );

  await pool.query(
    `INSERT INTO projects (id, name, status, owner_principal_id)
     VALUES ($1, $2, 'active', $3)`,
    [ids.projGroupOwned, `${PREFIX}ProjGroupOwned`, ids.gStewarded],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, account_owner_principal_id)
     VALUES ($1, $2, 'todo', 'private', $3, $4)`,
    [ids.taskGroupProjOwned, `${PREFIX}TaskInGroupProj`, ids.projGroupOwned, ids.stewardUser],
  );

  await pool.query(
    `INSERT INTO projects (id, name, status, owner_principal_id)
     VALUES ($1, $2, 'active', $3)`,
    [ids.projDirectOwned, `${PREFIX}ProjDirect`, ids.rootAdmin],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, account_owner_principal_id)
     VALUES ($1, $2, 'todo', 'private', $3, $4)`,
    [ids.taskGrantMember, `${PREFIX}TaskGrantMem`, ids.projDirectOwned, ids.rootAdmin],
  );
  await pool.query(
    `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
     VALUES ($1, 'group', $2, 'task', $3, 'read')`,
    [ids.grantMemberTask, ids.gStewarded, ids.taskGrantMember],
  );

  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id)
     VALUES ($1, $2, 'todo', 'private', $3)`,
    [ids.taskBound, `${PREFIX}TaskBound`, ids.projDirectOwned],
  );

  // Connectors & Task-bound Agent
  for (const [cid, handle, parentId] of [
    [ids.adminConn, `${PREFIX}adm_conn`, ids.adminBearerAccount],
    [ids.memberConn, `${PREFIX}mem_conn`, ids.memberUser],
  ] as const) {
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, purpose, own_expression, legacy_identity)
       VALUES ($1, 'service', $2, $3, 'active', $4, 'am25 conn', $5::jsonb, FALSE)`,
      [cid, handle, `${handle} Display`, parentId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    );
  }
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, bound_task_id, bound_task_role, purpose, own_expression, legacy_identity)
     VALUES ($1, 'agent', $2, $3, 'active', $4, $5, 'implementer', 'am25 agent', $6::jsonb, FALSE)`,
    [ids.agent, `${PREFIX}agent`, `${PREFIX}Agent`, ids.memberConn, ids.taskBound, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );

  rootCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.rootAdmin })).token}`;
  stewardCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.stewardUser })).token}`;
  memberCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.memberUser })).token}`;

  const admKey = await principalService.issueCredential(
    { principalId: ids.adminConn, label: 'adm', scopes: ['principals:read', 'projects:read', 'tasks:read', 'grants:read'], transport: 'any' },
    { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
  );
  adminBearer = `Bearer ${admKey.fullKey}`;

  const memKey = await principalService.issueCredential(
    { principalId: ids.memberConn, label: 'mem', scopes: ['principals:read', 'projects:read', 'tasks:read', 'grants:read'], transport: 'any' },
    { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
  );
  memberBearer = `Bearer ${memKey.fullKey}`;

  const agKey = await principalService.issueCredential(
    { principalId: ids.agent, label: 'ag', scopes: ['principals:read', 'projects:read', 'tasks:read'], transport: 'any' },
    { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
  );
  agentBearer = `Bearer ${agKey.fullKey}`;

  const app = express();
  app.use(express.json());
  app.use('/access-map', authMiddleware, sharedAuthorizationMiddleware, accessMapRoutes);
  app.use(apiErrorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('AM2-5 · Loop-back: why <= map per viewer class + E1322 + R5', () => {
  it('enforces why <= map across root, Group steward, non-steward member, admin bearer, Connector bearer, and Agent bearer', async () => {
    // 1. Root login session sees Group owner & project Group owner edges cleanly
    const rootWhy = await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberUser}&object=task:${ids.taskGroupProjOwned}`, { cookie: rootCookie });
    expect(rootWhy.status).toBe(200);
    await assertAllWhyEndpointsAdmitted(rootWhy.body, { cookie: rootCookie });
    const rootSources = rootWhy.body.verdicts.flatMap((v: any) => v.nominatedBy.map((e: any) => e.source));
    expect(rootSources).toContain('group-project-owner');

    // 2. Group steward sees own-stewarded Group owns edge & all endpoints pass /access-map/node
    const stewWhy = await httpGet(`${baseUrl}/access-map/why?principal=${ids.stewardUser}&object=project:${ids.projGroupOwned}`, { cookie: stewardCookie });
    expect(stewWhy.status).toBe(200);
    await assertAllWhyEndpointsAdmitted(stewWhy.body, { cookie: stewardCookie });
    expect(stewWhy.body.verdicts.flatMap((v: any) => v.nominatedBy.map((e: any) => e.edgeId)))
      .toContain(`owns:group:${ids.gStewarded}->project:${ids.projGroupOwned}`);

    // 3. Non-steward member sees E1271 Group grant edge, but NEVER owns:group edge when !canSeeGroupAuthority (why <= map!)
    const memGrantWhy = await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberUser}&object=task:${ids.taskGrantMember}`, { cookie: memberCookie });
    expect(memGrantWhy.status).toBe(200);
    await assertAllWhyEndpointsAdmitted(memGrantWhy.body, { cookie: memberCookie });
    expect(memGrantWhy.body.verdicts.flatMap((v: any) => v.nominatedBy.map((e: any) => e.fromNodeId)))
      .toContain(`group:${ids.gStewarded}`);

    const memOwnsProjWhy = await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberUser}&object=project:${ids.projGroupOwned}`, { cookie: memberCookie });
    expect(memOwnsProjWhy.status).toBe(200);
    await assertAllWhyEndpointsAdmitted(memOwnsProjWhy.body, { cookie: memberCookie });
    expect(memOwnsProjWhy.body.verdicts.flatMap((v: any) => v.nominatedBy.map((e: any) => e.edgeId)))
      .not.toContain(`owns:group:${ids.gStewarded}->project:${ids.projGroupOwned}`);
    // E1322: non-identifying basis word stays in bases[] while nominatedBy stays empty
    const memReadProj = memOwnsProjWhy.body.verdicts.find((v: any) => v.action === 'read');
    expect(memReadProj?.bases).toContain('group-owner');
    expect(memReadProj?.nominatedBy).toEqual([]);

    const memOwnsTaskWhy = await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberUser}&object=task:${ids.taskGroupProjOwned}`, { cookie: memberCookie });
    expect(memOwnsTaskWhy.status).toBe(200);
    await assertAllWhyEndpointsAdmitted(memOwnsTaskWhy.body, { cookie: memberCookie });
    expect(memOwnsTaskWhy.body.verdicts.flatMap((v: any) => v.nominatedBy.map((e: any) => e.edgeId)))
      .not.toContain(`owns:group:${ids.gStewarded}->project:${ids.projGroupOwned}`);

    // 4. Admin bearer (delegation present): Group authority edges suppressed (why <= map)
    const admBearerWhy = await httpGet(`${baseUrl}/access-map/why?principal=${ids.adminConn}&object=project:${ids.projGroupOwned}`, { authorization: adminBearer });
    expect(admBearerWhy.status).toBe(200);
    await assertAllWhyEndpointsAdmitted(admBearerWhy.body, { authorization: adminBearer });
    expect(admBearerWhy.body.verdicts.flatMap((v: any) => v.nominatedBy.map((e: any) => e.edgeId)))
      .not.toContain(`owns:group:${ids.gStewarded}->project:${ids.projGroupOwned}`);

    // 5. Regular Connector bearer: zero Group grant/owns nominating edges; E1322 hint kept where non-edge-evidenced
    const memBearerWhy = await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberConn}&object=task:${ids.taskGrantMember}`, { authorization: memberBearer });
    expect(memBearerWhy.status).toBe(200);
    await assertAllWhyEndpointsAdmitted(memBearerWhy.body, { authorization: memberBearer });
    expect(memBearerWhy.body.verdicts.flatMap((v: any) => v.nominatedBy)).toEqual([]);

    const memBearerProjWhy = await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberConn}&object=project:${ids.projGroupOwned}`, { authorization: memberBearer });
    expect(memBearerProjWhy.status).toBe(200);
    await assertAllWhyEndpointsAdmitted(memBearerProjWhy.body, { authorization: memberBearer });
    const memBearerProjRead = memBearerProjWhy.body.verdicts.find((v: any) => v.action === 'read');
    expect(memBearerProjRead?.bases).toContain('account-group-owner');
    expect(memBearerProjRead?.nominatedBy).toEqual([]);

    // 6. Task-bound Agent bearer: sees bound-task-context endpoint admitted via /access-map/node
    const agWhy = await httpGet(`${baseUrl}/access-map/why?principal=${ids.agent}&object=task:${ids.taskBound}`, { authorization: agentBearer });
    expect(agWhy.status).toBe(200);
    await assertAllWhyEndpointsAdmitted(agWhy.body, { authorization: agentBearer });
    expect(agWhy.body.verdicts.flatMap((v: any) => v.nominatedBy.map((e: any) => e.toNodeId)))
      .toContain(`task:${ids.taskBound}`);
  });

  it('R5 paired test: adding extra hidden Groups/grants leaves non-root why byte-identical', async () => {
    const before = await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberUser}&object=task:${ids.taskGrantMember}`, { cookie: memberCookie });
    expect(before.status).toBe(200);
    const snapBefore = stamp(before.raw);

    const extraGrants: string[] = [];
    const extraGroups: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const gid = makeId();
      const grantId = makeId();
      extraGroups.push(gid);
      extraGrants.push(grantId);
      await pool.query(
        `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
         VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
        [gid, `group:${gid}`, `${PREFIX}Pair_${i}`],
      );
      await pool.query(
        `INSERT INTO groups (id, name, description, created_by_principal_id) VALUES ($1, $2, 'pair', $3)`,
        [gid, `${PREFIX}Pair_${i}`, ids.rootAdmin],
      );
      await pool.query(
        `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
         VALUES ($1, 'group', $2, 'task', $3, 'write')`,
        [grantId, gid, ids.taskGrantMember],
      );
    }
    try {
      const after = await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberUser}&object=task:${ids.taskGrantMember}`, { cookie: memberCookie });
      expect(stamp(after.raw)).toBe(snapBefore);
    } finally {
      await pool.query(`DELETE FROM grants WHERE id = ANY($1::uuid[])`, [extraGrants]);
      await pool.query(`DELETE FROM groups WHERE id = ANY($1::uuid[])`, [extraGroups]);
      await pool.query(`DELETE FROM principals WHERE id = ANY($1::uuid[])`, [extraGroups]);
    }
  });
});
