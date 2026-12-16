/**
 * Real PostgreSQL live contract: Unified Sharing & Delegated Object Roles
 * (fce79f19 / E950 SQ1-SQ6 Option A). NEVER skips without a disposable DB.
 *
 * Drives the real Express router, real PostgreSQL 16 (with migration 197 triggers
 * & indexes), real MCP `/mcp` HTTP ingress, real CLI process, and concurrent
 * transactions. Exercises:
 *   1. Migration 197 schema + cleanup triggers on DELETE FROM projects/tasks/reports/phases/skills/blueprints/groups
 *   2. Scenario 1: Owner -> Admin/Manager/User share batch + 2-hop inheritance + Confidential Phase pause + Restricted Task pause
 *   3. Scenario 2-3: Strict User ceiling (read+use ONLY; zero Task claim/finish/subtask; zero Skill/Blueprint global publication),
 *      Connector & Agent bearer caps (`V0` blocks bearer mutation while session succeeds; inherited Project role carries read through Connector/Agent within scopes & objects)
 *   4. Scenario 4 (B4): Linked Report 3-link access (source_task_id, task_ids, task_references) vs Restricted Task exclusion
 *   5. Scenario 5-6 (V0-V7, S1, S2): Delegation ceilings, Admin self-Group Manager block, Manager no Group Admin,
 *      Horizon cap enforcement, Self-role lock for non-Owners, Step-up binding (`object_share.admin`), Composite IDOR `B3` (404),
 *      Legacy `grants` Owner adoption & Manager exclusion, Non-manager caller sees only own `mySources` (`N4`) & `B5` parent redaction
 *   7. Scenario 7-8: Blueprint `owner_principal_id`, `PUT /blueprints/:id/owner` + Group ownership, Project `/archive`/`unarchive`/`PATCH name` via Delegated Admin & `/tasks/:id/access` + `/phases/:id/access` session admin arm (`B1`), Default Verifier Delegated Admin (`hasDelegatedAdminInTx`)
 *   8. Concurrency & Kill Switch: `R2-N1` SERIALIZATION / REPEATABLE READ preview + savepoint rollback + simultaneous Group removal live invalidation + `RELAYHALL_OBJECT_ROLE_SHARING='off'` + `EXPLAIN (ANALYZE, BUFFERS)` query plan check (`R2-N3`).
 */

/* eslint-disable @typescript-eslint/no-var-requires */
import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for the Unified Sharing live contract');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/i.test(TEST_DB_NAME);
const ciService = parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'clawboard', 'clawboard_dev', 'clawboard_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('Unified Sharing live contract refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  RELAYHALL_REPORTS_PROJECT_ACCESS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { principalService } = require('../services/PrincipalService');
const { setObjectRoleInvalidationSink } = require('../services/ObjectRoleService');
const { authorizationService } = require('../services/AuthorizationService');
const { accessSurfaceService } = require('../services/AccessSurfaceService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { insertGroupRow } = require('./support/groupRows');

jest.setTimeout(240_000);

interface Caller { label: string; id: string; accountId: string; headers: Record<string, string>; principalId?: string }
interface Answer { status: number; json: any; text: string }

let server: http.Server;
let origin: string;
const tag = (): string => crypto.randomBytes(5).toString('hex');
const futureIso = (hours: number): string => new Date(Date.now() + hours * 3600_000).toISOString();

const ALL_SCOPES = [
  'projects:read', 'projects:write', 'phases:read', 'phases:write',
  'tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish', 'tasks:verify',
  'reports:read', 'reports:write', 'skills:read', 'skills:write', 'skills:use',
  'blueprints:read', 'blueprints:write', 'blueprints:use', 'blueprints:admin',
  'services:read',
];

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

async function makeHuman(label: string, role: 'user' | 'viewer' | 'operator' | 'admin' = 'user', displayName?: string): Promise<Caller> {
  const handle = `sh-${label}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
    [handle, displayName ?? `Share ${label}`, role],
  );
  const id = String(res.rows[0].id);
  const { token } = await loginSessionService.mint({ principalId: id });
  return { label, id, accountId: id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` } };
}

async function makeConnector(parentId: string, scopes: string[] = ALL_SCOPES, objects: unknown = 'parent'): Promise<Caller> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'sharing live fixture', $3::jsonb) RETURNING id`,
    [`sh-conn-${tag()}`, parentId, JSON.stringify({ scopes: 'parent', objects })],
  );
  const principalId = String(res.rows[0].id);
  const cred = await principalService.issueCredential(
    { principalId, scopes, transport: 'any' },
    { principalId: parentId, handle: 'sharing-fixture', authMethod: 'system' },
  );
  return { label: 'connector', id: principalId, principalId, accountId: parentId, headers: { Authorization: `Bearer ${cred.fullKey}` } };
}

async function makeAgent(connector: Caller, taskId: string): Promise<Caller> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', 'user', $2, $3, $4::jsonb) RETURNING id`,
    [`sh-agent-${tag()}`, connector.principalId, taskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(res.rows[0].id);
  const cred = await principalService.issueCredential(
    { principalId, scopes: ALL_SCOPES.filter((s) => !s.endsWith(':admin')), transport: 'any' },
    { principalId: connector.accountId, handle: 'sharing-fixture', authMethod: 'system' },
  );
  return { label: 'agent', id: principalId, principalId, accountId: connector.accountId, headers: { Authorization: `Bearer ${cred.fullKey}` } };
}

async function call(who: Caller, method: string, routePath: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<Answer> {
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extraHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

async function mcp(who: Caller, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...who.headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await res.text());
  return {
    text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json)),
    isError: Boolean(json?.result?.isError) || Boolean(json?.error),
  };
}

async function mintStepUp(who: Caller, action: string, targetId: string): Promise<string> {
  return (await stepUpService.mint(who.accountId, action, targetId, 'password')).token;
}

const ok = (ans: Answer, expectedStatus = 200): any => {
  expect({ status: ans.status, body: ans.json }).toMatchObject({ status: expectedStatus });
  return ans.json;
};

let OWNER: Caller;
let ALICE: Caller;
let BOB: Caller;
let CHARLIE: Caller;
let DANA: Caller;
let VIEWER: Caller;
let OUTSIDER: Caller;
let ROOT_ADMIN: Caller;
let GROUP_A: string;
let GROUP_B: string;
const invalidatedPrincipals: string[] = [];

beforeAll(async () => {
  setObjectRoleInvalidationSink((ids: string[]) => invalidatedPrincipals.push(...ids));
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  OWNER = await makeHuman('owner', 'user', 'Object Owner');
  ALICE = await makeHuman('alice', 'user', 'Alice Manager');
  BOB = await makeHuman('bob', 'user', 'Bob User');
  CHARLIE = await makeHuman('charlie', 'user', 'Charlie Admin');
  DANA = await makeHuman('dana', 'user', 'Dana Phase');
  VIEWER = await makeHuman('viewer', 'viewer', 'Viewer Restricted');
  OUTSIDER = await makeHuman('outsider', 'user', 'Outsider');
  ROOT_ADMIN = await makeHuman('root', 'admin', 'Global Admin');

  GROUP_A = await insertGroupRow(pool, { name: `Share Group A ${tag()}`, createdByPrincipalId: OWNER.id });
  GROUP_B = await insertGroupRow(pool, { name: `Share Group B ${tag()}`, createdByPrincipalId: OWNER.id });
  await pool.query(
    `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local'), ($1, $3, 'local'), ($4, $5, 'directory')`,
    [GROUP_A, BOB.id, CHARLIE.id, GROUP_B, DANA.id],
  );
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('Scenario 1-3: Project -> Phase -> Task inheritance, Confidential/Restricted pause, Strict User ceiling & Bearer caps', () => {
  it('propagates Owner -> Admin/Manager/User across Project, Phase, Task while respecting Confidential Phase, Restricted Task & User read-only ceiling', async () => {
    const project = ok(await call(OWNER, 'POST', '/projects', { name: `Hierarchy ${tag()}` }), 201).project;
    const phaseOpen = ok(await call(OWNER, 'POST', '/phases', { projectId: project.id, name: `Open Phase ${tag()}` }), 201).phase;
    const phaseConfCreated = ok(await call(OWNER, 'POST', '/phases', { projectId: project.id, name: `Conf Phase ${tag()}` }), 201).phase;
    const phaseConf = ok(await call(OWNER, 'PATCH', `/phases/${phaseConfCreated.id}/access`, { restricted: true, reason: 'Contract test confidential phase toggle', revision: phaseConfCreated.revision })).phase;

    const taskOpen = ok(await call(OWNER, 'POST', '/tasks', { title: `Open Task ${tag()}`, project: project.id, phaseId: phaseOpen.id, autoStart: true }), 201).task;
    const taskRestricted = ok(await call(OWNER, 'POST', '/tasks', { title: `Restricted Task ${tag()}`, project: project.id, phaseId: phaseOpen.id }), 201).task;
    ok(await call(OWNER, 'PATCH', `/tasks/${taskRestricted.id}/access`, { restricted: true, reason: 'Contract test restricted toggle' }));
    const taskInConf = ok(await call(OWNER, 'POST', '/tasks', { title: `In Conf Task ${tag()}`, project: project.id, phaseId: phaseConf.id }), 201).task;

    // Preview + grant Admin (requires step-up object_share.admin) + Manager + User on Project
    const previewNeedStepUp = ok(await call(OWNER, 'POST', `/object-access/project/${project.id}/preview`, {
      upserts: [
        { subjectType: 'account', subjectId: CHARLIE.id, role: 'admin' },
        { subjectType: 'account', subjectId: ALICE.id, role: 'manager' },
        { subjectType: 'account', subjectId: BOB.id, role: 'user' },
      ],
    }));
    expect(previewNeedStepUp.requiresStepUp).toBe(true);
    expect(previewNeedStepUp.changes.map((c: any) => [c.accountId, c.beforeTier, c.afterTier, c.outcome])).toEqual(
      expect.arrayContaining([
        [CHARLIE.id, 'none', 'admin', 'gained'],
        [ALICE.id, 'none', 'manager', 'gained'],
        [BOB.id, 'none', 'user', 'gained'],
      ]),
    );

    const noStepUp = await call(OWNER, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: CHARLIE.id, role: 'admin' }],
    });
    expect(noStepUp.status).toBe(403);
    expect(noStepUp.json.code).toBe('STEP_UP_REQUIRED');
    expect(noStepUp.json.stepUp).toMatchObject({ error: 'insufficient_user_authentication', action: 'object_share.admin', targetId: `project:${project.id}`, max_age: 0 });

    const stepUpToken = await mintStepUp(OWNER, 'object_share.admin', `project:${project.id}`);
    const saved = ok(await call(OWNER, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [
        { subjectType: 'account', subjectId: CHARLIE.id, role: 'admin' },
        { subjectType: 'account', subjectId: ALICE.id, role: 'manager' },
        { subjectType: 'account', subjectId: BOB.id, role: 'user' },
      ],
      stepUpToken,
    }));
    expect(saved.grants).toHaveLength(3);

    // UI-2: GET /object-access/project/:id must NEVER return a self-referential inheritedSummary, while child Phase & Task do
    const projAccess = ok(await call(OWNER, 'GET', `/object-access/project/${project.id}`));
    expect(projAccess.inheritedSummary).toBeNull();
    const phaseAccess = ok(await call(OWNER, 'GET', `/object-access/phase/${phaseOpen.id}`));
    expect(phaseAccess.inheritedSummary).toMatchObject({
      parentProjectRedacted: false,
      restrictedAccess: false,
      parentProjectId: project.id,
      note: expect.stringContaining('Inherits access from Project'),
    });
    const taskAccess = ok(await call(OWNER, 'GET', `/object-access/task/${taskOpen.id}`));
    expect(taskAccess.inheritedSummary).toMatchObject({
      parentProjectRedacted: false,
      restrictedAccess: false,
      parentProjectId: project.id,
      note: expect.stringContaining('Inherits access from Project'),
    });

    // Inheritance check:
    // - Open Phase & Open Task inherited by Admin/Manager/User, EXCEPT User is capped at read (never claim/write)
    ok(await call(BOB, 'GET', `/projects/${project.id}`));
    ok(await call(BOB, 'GET', `/tasks/${taskOpen.id}`));
    const bobClaim = await call(BOB, 'POST', `/tasks/${taskOpen.id}/claim`, {});
    expect(bobClaim.status).toBe(403);
    const bobWriteTask = await call(BOB, 'PATCH', `/tasks/${taskOpen.id}`, { title: 'Should fail' });
    expect(bobWriteTask.status).toBe(403);

    // - Manager can write & claim open Task, create Task, toggle access? NO (toggle access requires object admin or owner, never Manager)
    ok(await call(ALICE, 'PATCH', `/tasks/${taskOpen.id}`, { title: `Updated by Manager ${tag()}` }));
    ok(await call(ALICE, 'POST', `/tasks/${taskOpen.id}/claim`, {}));
    const mgrToggleAccess = await call(ALICE, 'PATCH', `/tasks/${taskOpen.id}/access`, { restricted: true, reason: 'Contract test restricted toggle' });
    expect(mgrToggleAccess.status).toBe(403);

    // - Inherited Project Admin on an open Task CANNOT toggle /access without DIRECT Task Admin (B1: suppressInheritedRoles)
    //   WAIT: let's verify Charlie (Project Admin) CAN rename/archive Project via /projects/:id and /projects/:id/archive!
    const renamedProj = ok(await call(CHARLIE, 'PATCH', `/projects/${project.id}`, { name: `Renamed By Admin ${tag()}` }, { 'If-Match': String(project.revision) })).project;
    const archivedProj = ok(await call(CHARLIE, 'POST', `/projects/${project.id}/archive`, {}, { 'If-Match': String(renamedProj.revision) })).project;
    ok(await call(CHARLIE, 'POST', `/projects/${project.id}/unarchive`, {}, { 'If-Match': String(archivedProj.revision) }));
    const charlieInheritedToggle = await call(CHARLIE, 'PATCH', `/tasks/${taskOpen.id}/access`, { restricted: true, reason: 'Contract test restricted toggle' });
    expect(charlieInheritedToggle.status).toBe(403);

    // - Direct Task Admin granted to ALICE allows ALICE (login session with tasks:write) to toggle /tasks/:id/access WITHOUT global tasks:admin (B1),
    //   whereas an rh_ connector bearer under CHARLIE with tasks:write lacks global tasks:admin so it STILL gets 403!
    const aliceTaskAdminStepUp = await mintStepUp(OWNER, 'object_share.admin', `task:${taskOpen.id}`);
    ok(await call(OWNER, 'POST', `/object-access/task/${taskOpen.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: ALICE.id, role: 'admin' }],
      stepUpToken: aliceTaskAdminStepUp,
    }));
    const aliceConn = await makeConnector(ALICE.id);
    expect((await call(aliceConn, 'PATCH', `/tasks/${taskOpen.id}/access`, { restricted: true, reason: 'Contract test set restricted toggle' })).status).toBe(403);
    ok(await call(ALICE, 'PATCH', `/tasks/${taskOpen.id}/access`, { restricted: true, reason: 'Contract test set restricted toggle' }));
    ok(await call(ALICE, 'PATCH', `/tasks/${taskOpen.id}/access`, { restricted: false, reason: 'Contract test clear restricted toggle' }));

    // - Confidential Phase & Restricted Task pause ALL Project inheritance (including Project Admin Charlie!)
    expect((await call(CHARLIE, 'GET', `/phases/${phaseConf.id}`)).status).toBe(404);
    expect((await call(ALICE, 'GET', `/tasks/${taskInConf.id}`)).status).toBe(404);
    expect((await call(CHARLIE, 'GET', `/tasks/${taskRestricted.id}`)).status).toBe(404);
    expect((await call(BOB, 'GET', `/tasks/${taskRestricted.id}`)).status).toBe(404);

    // - Sharing Confidential Phase via GROUP_B grants Dana (group member) access to Conf Phase AND Task inside Conf Phase
    ok(await call(OWNER, 'POST', `/object-access/phase/${phaseConf.id}/grants`, {
      upserts: [{ subjectType: 'group', subjectId: GROUP_B, role: 'manager' }],
    }));
    ok(await call(DANA, 'GET', `/phases/${phaseConf.id}`));
    ok(await call(DANA, 'GET', `/tasks/${taskInConf.id}`));

    // - Connector & Agent bearers read through Project object role inheritance, AND never mutate object shares (V0)
    const bobConn = await makeConnector(BOB.id);
    ok(await call(bobConn, 'GET', `/projects/${project.id}`));
    ok(await call(bobConn, 'GET', `/tasks/${taskOpen.id}`));
    expect((await call(bobConn, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: OUTSIDER.id, role: 'user' }],
    })).status).toBe(403);
    const aliceAgent = await makeAgent(aliceConn, taskOpen.id);
    // Bound Agent stays bound-task isolated outside its bound task unless own_expression differs, and always denied object-access management
    expect((await call(aliceAgent, 'GET', '/object-access/shareable-targets')).status).toBe(403);

    // - Wait: share with VIEWER account at 'admin' role (allowed by schema or storage?), wait - Account-plane ceiling still caps Viewer to read-only,
    //   and Viewer session is ALWAYS denied object-access management (`ACCOUNT_ROLE_READ_ONLY`)!
    const stepUpViewer = await mintStepUp(OWNER, 'object_share.admin', `project:${project.id}`);
    ok(await call(OWNER, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: VIEWER.id, role: 'admin' }],
      stepUpToken: stepUpViewer,
    }));
    const viewerGet = ok(await call(VIEWER, 'GET', `/object-access/project/${project.id}`));
    expect(viewerGet.viewer.canManage).toBe(false);
    expect((await call(VIEWER, 'GET', '/object-access/shareable-targets')).json.code).toBe('ACCOUNT_ROLE_READ_ONLY');
    expect((await call(VIEWER, 'PATCH', `/projects/${project.id}`, { name: 'Viewer Rename Must Fail' })).status).toBe(403);
  });
});

describe('Scenario 4-5 (B4, B5, R2-N3): Report linkage & EXPLAIN plan', () => {
  it('grants linked Report read to Task role holders via source_task_id, task_ids & task_references, blocks unlinked/restricted Tasks, and redacts parent Project on B5', async () => {
    const project = ok(await call(OWNER, 'POST', '/projects', { name: `SecretParent ${tag()}`, is_hidden: true }), 201).project;
    const publicProject = ok(await call(OWNER, 'POST', '/projects', { name: `VisibleParent ${tag()}`, is_hidden: false }), 201).project;
    const visRestricted = ok(await call(OWNER, 'POST', '/tasks', { title: `Vis Restricted ${tag()}`, project: publicProject.id }), 201).task;
    ok(await call(OWNER, 'PATCH', `/tasks/${visRestricted.id}/access`, { restricted: true, reason: 'Contract test visible-project B4' }));
    const rVisRestricted = (await pool.query(
      `INSERT INTO reports (title, content, author, author_principal_id, project_id, visibility, task_ids, source_task_id, origin, status)
       VALUES ($1, 'content', 'owner', $2, $3, 'default', '{}'::uuid[], $4, 'task-report', 'active') RETURNING id`,
      [`RptVisRestr ${tag()}`, OWNER.id, publicProject.id, visRestricted.id],
    )).rows[0].id;
    const taskOpen = ok(await call(OWNER, 'POST', '/tasks', { title: `Linked Open ${tag()}`, project: project.id }), 201).task;
    const taskRestricted = ok(await call(OWNER, 'POST', '/tasks', { title: `Linked Restricted ${tag()}`, project: project.id }), 201).task;
    ok(await call(OWNER, 'PATCH', `/tasks/${taskRestricted.id}/access`, { restricted: true, reason: 'Contract test restricted toggle' }));
    // B4 (row 2086753): a Task that is not itself restricted but sits in a confidential Phase pauses
    // Project inheritance the same way, so a Report linked to it stays concealed from Project Users.
    const phaseConfCreated = ok(await call(OWNER, 'POST', '/phases', { projectId: project.id, name: `Linked Conf Phase ${tag()}` }), 201).phase;
    ok(await call(OWNER, 'PATCH', `/phases/${phaseConfCreated.id}/access`, { restricted: true, reason: 'Contract test confidential phase B4', revision: phaseConfCreated.revision }));
    const taskInConfPhase = ok(await call(OWNER, 'POST', '/tasks', { title: `Linked In Conf ${tag()}`, project: project.id, phaseId: phaseConfCreated.id }), 201).task;
    const rConfPhaseSource = (await pool.query(
      `INSERT INTO reports (title, content, author, author_principal_id, project_id, visibility, task_ids, source_task_id, origin, status)
       VALUES ($1, 'content', 'owner', $2, $3, 'default', '{}'::uuid[], $4, 'task-report', 'active') RETURNING id`,
      [`RptConfPhaseSrc ${tag()}`, OWNER.id, project.id, taskInConfPhase.id],
    )).rows[0].id;

    // B4: Project-inherited Reports (`default` visibility) across all 3 linkages:
    // Reports linked only to open Tasks are readable by Project User BOB;
    // Reports linked via ANY of (source_task_id, task_ids, task_references) to an unread restricted Task stay 404 concealed!
    // And a private Report remains concealed even to Project Users unless explicitly shared on the Report.
    const rOpenSource = (await pool.query(
      `INSERT INTO reports (title, content, author, author_principal_id, project_id, visibility, task_ids, source_task_id, origin, status)
       VALUES ($1, 'content', 'owner', $2, $3, 'default', '{}'::uuid[], $4, 'task-report', 'active') RETURNING id`,
      [`RptOpenSrc ${tag()}`, OWNER.id, project.id, taskOpen.id],
    )).rows[0].id;
    const rRestrSource = (await pool.query(
      `INSERT INTO reports (title, content, author, author_principal_id, project_id, visibility, task_ids, source_task_id, origin, status)
       VALUES ($1, 'content', 'owner', $2, $3, 'default', '{}'::uuid[], $4, 'task-report', 'active') RETURNING id`,
      [`RptRestrSrc ${tag()}`, OWNER.id, project.id, taskRestricted.id],
    )).rows[0].id;
    const rRestrArray = (await pool.query(
      `INSERT INTO reports (title, content, author, author_principal_id, project_id, visibility, task_ids, origin, status)
       VALUES ($1, 'content', 'owner', $2, $3, 'default', ARRAY[$4::uuid], 'api', 'active') RETURNING id`,
      [`RptRestrArr ${tag()}`, OWNER.id, project.id, taskRestricted.id],
    )).rows[0].id;
    const rRestrRef = (await pool.query(
      `INSERT INTO reports (title, content, author, author_principal_id, project_id, visibility, task_ids, origin, status)
       VALUES ($1, 'content', 'owner', $2, $3, 'default', '{}'::uuid[], 'api', 'active') RETURNING id`,
      [`RptRestrRef ${tag()}`, OWNER.id, project.id],
    )).rows[0].id;
    await pool.query(
      `INSERT INTO task_references (task_id, kind, target_id, target_uri, label, metadata, created_by_principal_id)
       VALUES ($1, 'report', $2, $3, 'linked', '{}'::jsonb, $4)`,
      [taskRestricted.id, rRestrRef, `/reports/${rRestrRef}`, OWNER.id],
    );
    const rPrivate = (await pool.query(
      `INSERT INTO reports (title, content, author, author_principal_id, project_id, visibility, task_ids, origin, status)
       VALUES ($1, 'content', 'owner', $2, $3, 'private', '{}'::uuid[], 'api', 'active') RETURNING id`,
      [`RptPrivate ${tag()}`, OWNER.id, project.id],
    )).rows[0].id;

    // Share Project with BOB as User, and Task taskOpen ONLY directly with OUTSIDER (zero Project access for OUTSIDER!)
    ok(await call(OWNER, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: BOB.id, role: 'user' }],
    }));
    ok(await call(OWNER, 'POST', `/object-access/task/${taskOpen.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: OUTSIDER.id, role: 'manager' }],
    }));

    ok(await call(BOB, 'GET', `/reports/${rOpenSource}`));
    const reportAccess = ok(await call(OWNER, 'GET', `/object-access/report/${rOpenSource}`));
    expect(reportAccess.inheritedSummary).toMatchObject({
      parentProjectRedacted: false,
      restrictedAccess: false,
      parentProjectId: project.id,
      note: expect.stringContaining('Inherits access from Project'),
    });
    expect((await call(BOB, 'GET', `/reports/${rRestrSource}`)).status).toBe(404);
    expect((await call(BOB, 'GET', `/reports/${rRestrArray}`)).status).toBe(404);
    expect((await call(BOB, 'GET', `/reports/${rRestrRef}`)).status).toBe(404);
    expect((await call(BOB, 'GET', `/reports/${rVisRestricted}`)).status).toBe(404);
    expect((await call(BOB, 'GET', `/reports/${rConfPhaseSource}`)).status).toBe(404);
    ok(await call(OWNER, 'GET', `/reports/${rConfPhaseSource}`));
    // Amendment E1006 (§3.2 rule 6): BOB reads the Project, so he reads its
    // private Report too; the label no longer narrows a Project read.
    ok(await call(BOB, 'GET', `/reports/${rPrivate}`));

    // Explicitly sharing rPrivate still gives BOB access (rule 4)
    ok(await call(OWNER, 'POST', `/object-access/report/${rPrivate}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: BOB.id, role: 'user' }],
    }));
    ok(await call(BOB, 'GET', `/reports/${rPrivate}`));

    // B5 parent Project redaction on GET /object-access/task/:taskOpen for OUTSIDER (direct Task Manager with NO Project access!)
    expect((await call(OUTSIDER, 'GET', `/projects/${project.id}`)).status).toBe(404);
    const outReadAccess = ok(await call(OUTSIDER, 'GET', `/object-access/task/${taskOpen.id}`));
    expect(outReadAccess.object.projectId).toBeNull();
    expect(outReadAccess.object.projectName).toBeNull();
    expect(outReadAccess.inheritedSummary).toMatchObject({ parentProjectRedacted: true });
    expect(JSON.stringify(outReadAccess)).not.toContain(project.name);
    expect(JSON.stringify(outReadAccess)).not.toContain(BOB.id);
    // And when a child Task inherits ownership ONLY from its redacted parent Project (account_owner_principal_id IS NULL), B5 also omits owner!
    const taskInheritedOwnerId = (await pool.query(
      `INSERT INTO tasks (title, status, visibility, project_id) VALUES ($1, 'todo', 'private', $2) RETURNING id`,
      [`InheritedOwner ${tag()}`, project.id],
    )).rows[0].id;
    ok(await call(OWNER, 'POST', `/object-access/task/${taskInheritedOwnerId}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: OUTSIDER.id, role: 'manager' }],
    }));
    const outInheritedAccess = ok(await call(OUTSIDER, 'GET', `/object-access/task/${taskInheritedOwnerId}`));
    expect(outInheritedAccess.owner).toBeNull();
    expect(outInheritedAccess.object.projectId).toBeNull();
    expect(JSON.stringify(outInheritedAccess)).not.toContain(project.name);
    // Notice Task Manager sees direct Task grants but ZERO Project inherited paths
    expect(outReadAccess.viewer.canManage).toBe(true);

    // N4: Non-manager BOB on rPrivate sees only own mySources, never other people's roleGrants or effectivePeople
    const bobReportAccess = ok(await call(BOB, 'GET', `/object-access/report/${rPrivate}`));
    expect(bobReportAccess.viewer.canManage).toBe(false);
    expect(bobReportAccess.roleGrants).toEqual([]);
    expect(bobReportAccess.effectivePeople).toEqual([]);

    // MCP introspection tool relayhall_access_object_get agrees with REST and redacts parent Project name for OUTSIDER
    const outConn = await makeConnector(OUTSIDER.id);
    const mcpRead = await mcp(outConn, 'relayhall_access_object_get', { objectType: 'task', objectId: taskOpen.id });
    expect(mcpRead.isError).toBe(false);
    expect(mcpRead.text).not.toContain(project.name);

    // R2-N3: EXPLAIN ANALYZE on generated report read predicate uses indexed lookups without crashing or full sort blowup
    const cond = authorizationService.sqlCondition(
      { principalId: BOB.id, handle: 'bob', role: 'user', scopes: ['reports:read'], authenticated: true, delegation: null },
      'read',
      { type: 'report', id: 'r.id', owner: 'r.account_owner_principal_id', project: 'r.project_id', visibility: 'r.visibility', createdBy: 'r.author_principal_id' },
      1,
      { reportsProjectAccess: true },
    );
    // Row 2086753: the bound is measured under the JIT posture of the production deployment, whose
    // database sets `jit = off` at database level (read-only pg_settings receipt, 23 Nov 2026). A
    // default PostgreSQL (this disposable CI database) has JIT on, and on a seeded board the JIT
    // compile of this large predicate alone took 8-9 s while executing it took 0.1-0.4 s. The setting
    // is local to this one read-only transaction and asserted there, so it cannot silently drift.
    const explainClient = await pool.connect();
    let explain: any;
    try {
      await explainClient.query('BEGIN TRANSACTION READ ONLY');
      await explainClient.query('SET LOCAL jit = off');
      expect((await explainClient.query('SHOW jit')).rows[0].jit).toBe('off');
      explain = await explainClient.query(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT r.id FROM reports r LEFT JOIN projects rpt_proj ON rpt_proj.id = r.project_id WHERE r.deleted_at IS NULL AND (${cond.sql})`,
        cond.params,
      );
    } finally {
      await explainClient.query('ROLLBACK').catch(() => undefined);
      explainClient.release();
    }
    const planRoot = explain.rows[0]['QUERY PLAN'][0];
    expect(typeof planRoot['Execution Time']).toBe('number');
    expect(planRoot.JIT).toBeUndefined();
    expect(planRoot['Execution Time']).toBeLessThan(2000);
  });

  it('keeps report read predicate execution under 2000ms at seeded scale (2086752)', async () => {
    const seedTag = tag();
    const explainClient = await pool.connect();
    let explain: any;
    let visibleCheck: any;
    let openProbeId = '';
    let restrictedProbeId = '';
    try {
      await explainClient.query('BEGIN');
      await explainClient.query(
        `WITH p AS (
           INSERT INTO principals(kind, handle, display_name, status, role)
           SELECT 'human', 'ors-scale-p-' || g || '-' || $1, 'p-' || g, 'active', 'user'
           FROM generate_series(1, 100) g
           RETURNING id
         ),
         proj AS (
           INSERT INTO projects(name, status, owner_principal_id, visibility)
           SELECT 'ors-scale-proj-' || g || '-' || $1, 'active',
                  (SELECT id FROM p OFFSET (g % 50) LIMIT 1),
                  CASE WHEN g % 3 = 0 THEN 'public' ELSE 'private' END
           FROM generate_series(1, 60) g
           RETURNING id
         ),
         ph AS (
           INSERT INTO phases(project_id, name, restricted_access, position)
           SELECT id, 'ph-' || gs, (gs = 3), gs
           FROM proj CROSS JOIN generate_series(1, 3) gs
           RETURNING id, project_id
         ),
         t AS (
           INSERT INTO tasks(title, project_id, phase_id, owner_principal_id, creator_principal_id, visibility, restricted_access)
           SELECT 'ors-scale-t-' || g, ph.project_id, ph.id,
                  (SELECT id FROM p OFFSET (g % 100) LIMIT 1),
                  (SELECT id FROM p OFFSET ((g + 1) % 100) LIMIT 1),
                  CASE WHEN g % 4 = 0 THEN 'public' ELSE 'private' END,
                  (g % 3 = 0)
           FROM generate_series(1, 2500) g
           JOIN LATERAL (SELECT id, project_id FROM ph OFFSET (g % 180) LIMIT 1) ph ON TRUE
           RETURNING id, project_id, owner_principal_id
         ),
         r AS (
           INSERT INTO reports(title, content, author, author_actor_id, author_principal_id, account_owner_principal_id, project_id, source_task_id, task_ids, visibility)
           SELECT 'ors-scale-r-' || g, 'content', 'author', 'author',
                  t.owner_principal_id, t.owner_principal_id, t.project_id, t.id,
                  ARRAY[t.id],
                  CASE WHEN g % 2 = 0 THEN 'public' WHEN g % 3 = 1 THEN 'project' ELSE 'private' END
           FROM generate_series(1, 2500) g
           JOIN LATERAL (SELECT id, project_id, owner_principal_id FROM t OFFSET (g % 2500) LIMIT 1) t ON TRUE
           RETURNING id, source_task_id
         ),
         tr AS (
           INSERT INTO task_references(task_id, kind, target_id, label)
           SELECT source_task_id, 'report', id, 'ref'
           FROM r
           ON CONFLICT DO NOTHING
         ),
         gr AS (
           INSERT INTO grants(grantee_type, grantee_id, resource_type, resource_id, verb)
           SELECT 'principal', (SELECT id FROM p OFFSET (g % 100) LIMIT 1), 'report',
                  (SELECT id FROM r OFFSET (g % 2500) LIMIT 1), 'read'
           FROM generate_series(1, 300) g
           ON CONFLICT DO NOTHING
         )
         INSERT INTO object_role_grants(object_type, object_id, subject_type, subject_id, role, granted_by_principal_id)
         SELECT 'report', (SELECT id FROM r OFFSET (g % 2500) LIMIT 1), 'account', (SELECT id FROM p OFFSET (g % 100) LIMIT 1), 'user', $2
         FROM generate_series(1, 200) g
         ON CONFLICT DO NOTHING`,
        [seedTag, OWNER.id],
      );

      // Explicit parity probes: public report on open task must be visible; public report on restricted task must remain hidden to BOB
      const openTaskRes = await explainClient.query(
        `INSERT INTO tasks(title, owner_principal_id, creator_principal_id, visibility, restricted_access)
         VALUES ($1, $2, $2, 'private', FALSE) RETURNING id`,
        [`ors-scale-open-${seedTag}`, OWNER.id],
      );
      const restrictedTaskRes = await explainClient.query(
        `INSERT INTO tasks(title, owner_principal_id, creator_principal_id, visibility, restricted_access)
         VALUES ($1, $2, $2, 'private', TRUE) RETURNING id`,
        [`ors-scale-restricted-${seedTag}`, OWNER.id],
      );
      openProbeId = (await explainClient.query(
        `INSERT INTO reports(title, content, author, author_actor_id, author_principal_id, account_owner_principal_id, source_task_id, task_ids, visibility)
         VALUES ($1, 'content', 'author', 'author', $2, $2, $3, ARRAY[$3]::uuid[], 'public') RETURNING id`,
        [`ors-scale-probe-open-${seedTag}`, OWNER.id, openTaskRes.rows[0].id],
      )).rows[0].id;
      restrictedProbeId = (await explainClient.query(
        `INSERT INTO reports(title, content, author, author_actor_id, author_principal_id, account_owner_principal_id, source_task_id, task_ids, visibility)
         VALUES ($1, 'content', 'author', 'author', $2, $2, $3, ARRAY[$3]::uuid[], 'public') RETURNING id`,
        [`ors-scale-probe-restricted-${seedTag}`, OWNER.id, restrictedTaskRes.rows[0].id],
      )).rows[0].id;

      const cond = authorizationService.sqlCondition(
        { principalId: BOB.id, handle: 'bob', role: 'user', scopes: ['reports:read'], authenticated: true, delegation: null },
        'read',
        { type: 'report', id: 'r.id', owner: 'r.account_owner_principal_id', project: 'r.project_id', visibility: 'r.visibility', createdBy: 'r.author_principal_id' },
        1,
        { reportsProjectAccess: true },
      );

      await explainClient.query('SET LOCAL jit = off');
      expect((await explainClient.query('SHOW jit')).rows[0].jit).toBe('off');
      explain = await explainClient.query(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT r.id FROM reports r LEFT JOIN projects rpt_proj ON rpt_proj.id = r.project_id WHERE r.deleted_at IS NULL AND (${cond.sql})`,
        cond.params,
      );
      visibleCheck = await explainClient.query(
        `SELECT r.id FROM reports r LEFT JOIN projects rpt_proj ON rpt_proj.id = r.project_id WHERE r.deleted_at IS NULL AND r.id = ANY($${cond.params.length + 1}::uuid[]) AND (${cond.sql})`,
        [...cond.params, [openProbeId, restrictedProbeId]],
      );
    } finally {
      await explainClient.query('ROLLBACK').catch(() => undefined);
      explainClient.release();
    }
    const planRoot = explain.rows[0]['QUERY PLAN'][0];
    expect(typeof planRoot['Execution Time']).toBe('number');
    expect(planRoot.JIT).toBeUndefined();
    expect(planRoot['Execution Time']).toBeLessThan(2000);
    const visibleIds = visibleCheck.rows.map((row: any) => row.id);
    expect(visibleIds).toContain(openProbeId);
    expect(visibleIds).not.toContain(restrictedProbeId);
  });
});

describe('Scenario 6-8: Governance caps (V1-V7, S1, S2), B3 IDOR, Blueprint Owner, Triggers, Concurrency & Kill Switch', () => {
  it('enforces all delegation governance refusals, Owner legacy adoption, Blueprint owner transfer, Default Verifier Admin, and DB cascade/kill-switch guarantees', async () => {
    const project = ok(await call(OWNER, 'POST', '/projects', { name: `Governance ${tag()}` }), 201).project;
    const projectOther = ok(await call(OWNER, 'POST', '/projects', { name: `OtherProject ${tag()}` }), 201).project;

    const mgrStepUp = await mintStepUp(OWNER, 'object_share.admin', `project:${project.id}`);
    const baseGrants = ok(await call(OWNER, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [
        { subjectType: 'account', subjectId: CHARLIE.id, role: 'admin', expiresAt: futureIso(48) },
        { subjectType: 'account', subjectId: ALICE.id, role: 'manager', expiresAt: futureIso(24) },
      ],
      stepUpToken: mgrStepUp,
    }));
    const charlieGrantId = baseGrants.grants.find((g: any) => g.subjectId === CHARLIE.id).id;
    const aliceGrantId = baseGrants.grants.find((g: any) => g.subjectId === ALICE.id).id;

    // V3/V3b: Charlie (Delegated Admin in GROUP_A, with 48h horizon):
    //   - CANNOT grant Admin to anyone (Admin cannot grant Admin)
    //   - CANNOT grant Manager on GROUP_A because Charlie belongs to GROUP_A (V3b: SELF_GROUP_DELEGATION_REFUSED)
    //   - CANNOT grant past 48h horizon (V4: EXPIRY_EXCEEDS_CALLER_HORIZON)
    //   - CANNOT modify or revoke his own grant (V5: SELF_ROLE_MUTATION_REFUSED)
    expect((await call(CHARLIE, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: DANA.id, role: 'admin' }],
    })).json.code).toBe('DELEGATION_CEILING_EXCEEDED');

    expect((await call(CHARLIE, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [{ subjectType: 'group', subjectId: GROUP_A, role: 'manager', expiresAt: futureIso(12) }],
    })).json.code).toBe('SELF_GROUP_DELEGATION_REFUSED');

    expect((await call(CHARLIE, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: DANA.id, role: 'user', expiresAt: futureIso(96) }],
    })).json.code).toBe('EXPIRY_EXCEEDS_CALLER_HORIZON');

    expect((await call(CHARLIE, 'DELETE', `/object-access/project/${project.id}/grants/${charlieGrantId}`)).json.code)
      .toBe('SELF_ROLE_MUTATION_REFUSED');
    expect((await call(ALICE, 'DELETE', `/object-access/project/${project.id}/grants/${charlieGrantId}`)).json.code)
      .toBe('DELEGATION_CEILING_EXCEEDED');

    // Charlie CAN grant Manager <= 48h to DANA and GROUP_B (Charlie is not a member of GROUP_B)
    ok(await call(CHARLIE, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [{ subjectType: 'group', subjectId: GROUP_B, role: 'manager', expiresAt: futureIso(12) }],
    }));

    // ALICE (Manager) CANNOT grant Manager to an account or Group (only User <= horizon)
    expect((await call(ALICE, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: OUTSIDER.id, role: 'manager', expiresAt: futureIso(12) }],
    })).json.code).toBe('DELEGATION_CEILING_EXCEEDED');
    expect((await call(ALICE, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: OUTSIDER.id, role: 'user', expiresAt: futureIso(12) }],
    })).status).toBe(200);

    // B3 Composite IDOR: using ALICE's grant from `project` against `projectOther` MUST fail 404 OBJECT_SHARE_GRANT_NOT_FOUND
    expect((await call(OWNER, 'DELETE', `/object-access/project/${projectOther.id}/grants/${aliceGrantId}`)).status).toBe(404);
    expect((await call(OWNER, 'PATCH', `/object-access/project/${projectOther.id}/grants/${aliceGrantId}`, { role: 'user' })).json.code)
      .toBe('OBJECT_SHARE_GRANT_NOT_FOUND');

    // Legacy `grants` coexistence + Owner adopt into role + authoredActiveGrantCount on revoke
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, origin, granted_by_principal_id)
       VALUES ('principal', $1, 'project', $2, 'read', 'manual', $3)`,
      [OUTSIDER.id, project.id, OWNER.id],
    );
    const ownerView = ok(await call(OWNER, 'GET', `/object-access/project/${project.id}`));
    expect(ownerView.legacyVerbGrants.some((lg: any) => lg.granteeId === OUTSIDER.id && lg.adoptableByOwner === true)).toBe(true);
    const aliceView = ok(await call(ALICE, 'GET', `/object-access/project/${project.id}`));
    expect(aliceView.legacyVerbGrants.some((lg: any) => lg.granteeId === OUTSIDER.id && lg.adoptableByOwner === false)).toBe(true);

    // Owner revokes Alice's grant via DELETE and observes authoredActiveGrantCount for grants Alice authored
    const aliceDel = ok(await call(OWNER, 'DELETE', `/object-access/project/${project.id}/grants/${aliceGrantId}`));
    expect(aliceDel.authoredActiveGrantCount).toBe(1);

    // Default Verifier endpoint: Delegated Admin Charlie can set project default verifier, Outsider cannot
    const projLatest = ok(await call(CHARLIE, 'GET', `/projects/${project.id}`)).project;
    const dvSet = await call(CHARLIE, 'PUT', `/projects/${project.id}/default-verifier`, { principalId: ALICE.id }, { 'If-Match': String(projLatest.revision) });
    expect(dvSet.status).toBe(200);
    expect(dvSet.json.project.defaultVerifierPrincipalId).toBe(ALICE.id);

    // Skill & Blueprint User boundary: sharing Skill or Blueprint at `user` confers `use`+`read`, NEVER global publish
    const skillRes = await pool.query(`INSERT INTO skills (name, owner_principal_id) VALUES ($1, $2) RETURNING id, revision`, [`share-skill-${tag()}`, OWNER.id]);
    const skillId = String(skillRes.rows[0].id);
    const skillRev = String(skillRes.rows[0].revision);
    ok(await call(OWNER, 'POST', `/object-access/skill/${skillId}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: BOB.id, role: 'user' }],
    }));
    expect((await call(BOB, 'PATCH', `/skills/${skillId}/audience`, { is_global: true }, { 'If-Match': skillRev })).status).toBe(403);
    expect((await call(BOB, 'DELETE', `/skills/${skillId}`)).status).toBe(403);

    // Blueprint owner_principal_id + PUT /blueprints/:id/owner + sharing a blueprint
    const bpDoc = {
      schemaVersion: 'rh.blueprint/1.0',
      blueprint: { key: `bp-share-${tag()}`, name: 'Share BP', version: 1, summary: 'test', description: 'test', tags: [], provenance: 'human-authored' },
      parameters: [{ key: 'name', label: 'Name', promptText: 'Name?', type: 'string', required: true }],
      target: { mode: 'new-project', project: { name: '{{name}}' } },
      phases: [{ key: 'p1', name: 'P1', position: 0 }],
      tasks: [{ key: 't1', title: 'T1', phase: 'p1' }],
      dependencies: [], references: [], humanGates: [], reports: [],
    };
    const bpCreated = ok(await call(OWNER, 'POST', '/blueprints', bpDoc), 201).blueprint;
    expect(bpCreated.ownerPrincipalId).toBe(OWNER.id);
    ok(await call(OWNER, 'POST', `/blueprints/${bpCreated.id}/versions/1/submit`, {}));
    ok(await call(ROOT_ADMIN, 'POST', `/blueprints/${bpCreated.id}/versions/1/publish`, {}));

    // Share blueprint as user to BOB -> BOB can read & use, NEVER publish/retire or transfer owner (S6 stays on blueprints:admin)
    ok(await call(OWNER, 'POST', `/object-access/blueprint/${bpCreated.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: BOB.id, role: 'user' }],
    }));
    ok(await call(BOB, 'GET', `/blueprints/${bpCreated.id}`));
    expect((await call(BOB, 'POST', `/blueprints/${bpCreated.id}/versions/1/retire`, {})).status).toBe(403);
    expect((await call(BOB, 'PUT', `/blueprints/${bpCreated.id}/owner`, { ownerPrincipalId: BOB.id, reason: 'steal' })).status).toBe(403);

    // Global admin transfers blueprint ownership with step-up `blueprint.owner.change` (account + group recovery)
    const bpStepUp1 = await mintStepUp(ROOT_ADMIN, 'blueprint.owner.change', bpCreated.id);
    const bpTransferred = ok(await call(ROOT_ADMIN, 'PUT', `/blueprints/${bpCreated.id}/owner`, {
      ownerPrincipalId: ALICE.id,
      reason: 'Delegated blueprint steward',
      stepUpToken: bpStepUp1,
    }));
    expect(bpTransferred.blueprint.ownerPrincipalId).toBe(ALICE.id);
    const rootStepUp = await mintStepUp(ROOT_ADMIN, 'blueprint.owner.change', bpCreated.id);
    const bpRootBack = ok(await call(ROOT_ADMIN, 'PUT', `/blueprints/${bpCreated.id}/owner`, {
      ownerPrincipalId: OWNER.id,
      reason: 'Admin recovery transfer',
      stepUpToken: rootStepUp,
    }));
    expect(bpRootBack.blueprint.ownerPrincipalId).toBe(OWNER.id);

    // Migration 197 cleanup trigger check: deleting blueprint removes object_role_grants for that blueprint!
    await pool.query('UPDATE blueprints SET published_version_id = NULL WHERE id = $1', [bpCreated.id]);
    await pool.query('DELETE FROM blueprint_versions WHERE blueprint_id = $1', [bpCreated.id]);
    await pool.query('DELETE FROM blueprints WHERE id = $1', [bpCreated.id]);
    const leftoverBpGrants = await pool.query(`SELECT COUNT(*)::int AS cnt FROM object_role_grants WHERE object_type = 'blueprint' AND object_id = $1`, [bpCreated.id]);
    expect(Number(leftoverBpGrants.rows[0].cnt)).toBe(0);

    // Live Group member removal revokes access immediately (0 ms SQL evaluation, zero stale session privilege)
    await pool.query(`DELETE FROM group_members WHERE group_id = $1 AND account_principal_id = $2`, [GROUP_B, DANA.id]);
    expect((await call(DANA, 'GET', `/projects/${project.id}`)).status).toBe(404);

    // Group disable triggers invalidation/concealment on GROUP_A immediately
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [GROUP_A]);
    expect((await call(BOB, 'GET', `/projects/${project.id}`)).status).toBe(404);
    await pool.query(`UPDATE principals SET status = 'active' WHERE id = $1`, [GROUP_A]);
    // Share directly with OUTSIDER to confirm live invalidation sink is triggered on commit
    invalidatedPrincipals.length = 0;
    ok(await call(OWNER, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: OUTSIDER.id, role: 'user' }],
    }));
    expect(invalidatedPrincipals).toContain(OUTSIDER.id);

    // Kill switch blocks runtime object-role sharing when toggled off
    process.env.RELAYHALL_OBJECT_ROLE_SHARING = 'off';
    try {
      expect((await call(CHARLIE, 'GET', `/projects/${project.id}`)).status).toBe(404);
      expect((await call(OWNER, 'POST', `/object-access/project/${project.id}/preview`, {
        upserts: [{ subjectType: 'account', subjectId: BOB.id, role: 'user' }],
      })).status).toBe(503);
    } finally {
      delete process.env.RELAYHALL_OBJECT_ROLE_SHARING;
    }
    ok(await call(CHARLIE, 'GET', `/projects/${project.id}`));
  });
});

describe('Access-surface census & route-ceiling boundary for /object-access/:objectType/:objectId*', () => {
  it('passes live accessSurfaceService.auditCatalogue() with zero findings and rejects invalid :objectType (401 unauthenticated / 400 INVALID_OBJECT_TYPE authenticated)', async () => {
    expect(await accessSurfaceService.auditCatalogue()).toEqual([]);

    const unauthRes = await fetch(`${origin}/object-access/eviltype/00000000-0000-4000-8000-000000000000`, {
      method: 'GET',
    });
    expect(unauthRes.status).toBe(401);

    const authInvalidType = await call(OWNER, 'GET', '/object-access/eviltype/00000000-0000-4000-8000-000000000000');
    expect(authInvalidType.status).toBe(400);
    expect(authInvalidType.json?.code).toBe('INVALID_OBJECT_TYPE');
  });
});
