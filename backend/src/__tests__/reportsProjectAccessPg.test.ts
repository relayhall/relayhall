/**
 * Slice PAK-R1 (Card f2437acd): "Reports follow Projects" live PostgreSQL suite.
 *
 * Verifies against a real disposable PostgreSQL database:
 * 1. Runtime switch (`RELAYHALL_REPORTS_PROJECT_ACCESS` / `setReportsProjectAccessEnabled`)
 *    in both OFF and ON modes, plus per-method overrides.
 * 2. §3.2 Rules 1–7 across `GET /reports` (list SQL) and `GET /reports/:id` (point SQL + JS):
 *    - Rule 1: Non-delegated Administrator
 *    - Rule 2 & 7: Report author, Account owner, and Group Account owner
 *    - Rule 3: Task role holder on linked Task
 *    - Rule 4 (N5): Unexpired direct/wildcard `report` grant and `report` Access Profile
 *    - Rule 5: Unprojected (`project_id IS NULL`) vs Project-attached (`project_id IS NOT NULL`)
 *      via Project steward, Group Project steward, Project grant, and shared Project visibility,
 *      while private Reports in shared Projects stay private; concealed 404 when denied
 *    - Rule 6: Connector and task-bound Agent (`bound-task-context`) requiring Account owner
 *      Project read
 * 3. Q21 ★A: `reports_reader` (`x-reports-read-key`) reads all Reports when OFF and only
 *    `project_id IS NULL` Reports when ON (concealed 404 on `project_id IS NOT NULL`).
 * 4. Q14 ★A & Q13 ★A: Report filing (`POST /reports`, `PATCH /reports/:id` setting/moving/clearing
 *    `project_id`) requires Project `write`/`admin` (concealed 404 `PROJECT_NOT_FOUND` at Project
 *    `read` or none), while Task Reports (`POST /tasks/:id/report`) inherit the Task's Project
 *    automatically and Task creation (`POST /tasks`) remains at Project `read`.
 * 5. N8: `TaskReportLinkService` (`POST /tasks/:id/report-links`) and `GrantListService`
 *    (`GET /grants`) honour the Project-scoped Report read decision.
 * 6. E537 4-plane parity for admin-only `GET /reports/access-dry-run`, MCP
 *    `relayhall_reports_access_dry_run`, and CLI `relayhall reports access-dry-run --json`.
 */
import http from 'http';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) {
  describe.skip('PAK-R1 Live PostgreSQL Suite — Reports follow Projects', () => {
    it('skips when RELAYHALL_TEST_DB_URL is unset', () => {});
  });
} else {
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/i.test(database);
const ci = process.env.CI === 'true' && parsed.hostname === 'postgres' && database === 'relayhall_ci';
if (
  !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
  ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'clawboard', 'clawboard_dev', 'clawboard_prod'].includes(database) ||
  (!local && !ci)
) {
  throw new Error('reportsProjectAccessLive.test.ts requires an explicitly disposable test database');
}

const REPORTS_READ_KEY = `rhrk_${crypto.randomBytes(18).toString('hex')}`;
Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_REPORTS_READ_API_KEY: REPORTS_READ_KEY,
  RELAYHALL_TELEMETRY_PEPPERS: JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: 'test',
});
delete process.env.BOOT_CHECK;

const express = require('express');
const { pool } = require('../db/connection');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const {
  resetReportsProjectAccessOverrides,
  setReportsProjectAccessEnabled,
} = require('../services/AuthorizationService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(120000);

const RUN = crypto.randomBytes(4).toString('hex');
const tag = (prefix = 'pakr1') => `${prefix}-${RUN}-${crypto.randomBytes(4).toString('hex')}`;
const CLI = path.resolve(__dirname, '..', '..', '..', 'cli', 'relayhall');
const SCOPES = ['tasks:read', 'tasks:write', 'reports:read', 'reports:write', 'projects:read', 'projects:write'];

interface Caller {
  id: string;
  handle: string;
  headers: Record<string, string>;
  token?: string;
}

let server: http.Server;
let origin: string;
const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pak-r1-cli-'));

async function human(role = 'user', scopes = SCOPES): Promise<Caller> {
  const handle = tag('usr');
  const id = (
    await pool.query(
      "INSERT INTO principals(kind,handle,display_name,status,role) VALUES('human',$1,$1,'active',$2) RETURNING id",
      [handle, role],
    )
  ).rows[0].id;
  const session = await loginSessionService.mint({ principalId: id });
  const scratchId = (
    await pool.query(
      `INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,purpose,own_expression)
       VALUES('service',$1,$1,'active',$2,'PAK-R1 scratch carrier',$3::jsonb) RETURNING id`,
      [tag('scratch'), id, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )
  ).rows[0].id;
  const key = await principalService.issueCredential(
    { principalId: scratchId, scopes: ['reports:read'], transport: 'any' },
    { principalId: id, handle: 'pak-r1-fixture', authMethod: 'system' },
  );
  await pool.query(
    'UPDATE principal_credentials SET principal_id = $2, scopes = $3::jsonb WHERE id = $1',
    [key.credentialId, id, JSON.stringify(scopes)],
  );
  await pool.query('DELETE FROM principals WHERE id = $1', [scratchId]);
  principalService.invalidatePrincipals([id, scratchId]);
  return {
    id,
    handle,
    token: key.fullKey,
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` },
  };
}

async function connector(
  parent: Caller,
  scopes = SCOPES,
  ownExpression: unknown = { scopes: 'parent', objects: 'parent' },
): Promise<Caller> {
  const handle = tag('conn');
  const id = (
    await pool.query(
      `INSERT INTO principals(kind,handle,display_name,status,role,parent_principal_id,purpose,own_expression)
       VALUES('service',$1,$1,'active','user',$2,'PAK-R1 fixture connector',$3::jsonb) RETURNING id`,
      [handle, parent.id, JSON.stringify(ownExpression)],
    )
  ).rows[0].id;
  const key = await principalService.issueCredential(
    { principalId: id, scopes, transport: 'any' },
    { principalId: parent.id, handle: 'pak-r1-fixture', authMethod: 'system' },
  );
  return {
    id,
    handle,
    token: key.fullKey,
    headers: { Authorization: `Bearer ${key.fullKey}` },
  };
}

async function warrant(holderId: string): Promise<string> {
  const profile = (await pool.query('INSERT INTO access_profiles(name) VALUES($1) RETURNING id', [tag('prof')])).rows[0].id;
  const version = (
    await pool.query('INSERT INTO access_profile_versions(profile_id,version_number) VALUES($1,1) RETURNING id', [profile])
  ).rows[0].id;
  return (
    await pool.query(
      'INSERT INTO warrants(name,holder_principal_id,ceiling_profile_version_id,created_by_principal_id) VALUES($1,$2,$3,$2) RETURNING id',
      [tag('war'), holderId, version],
    )
  ).rows[0].id;
}

async function agent(parent: Caller, taskId: string): Promise<Caller> {
  const handle = tag('agt');
  const warrantId = await warrant(parent.id);
  const id = (
    await pool.query(
      `INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,bound_task_id,bound_task_role,minted_under_warrant_id,purpose,own_expression)
       VALUES('agent',$1,$1,'active',$2,$3,'implementer',$4,'PAK-R1 fixture agent',$5::jsonb) RETURNING id`,
      [handle, parent.id, taskId, warrantId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )
  ).rows[0].id;
  const key = await principalService.issueCredential(
    { principalId: id, scopes: SCOPES, transport: 'any' },
    { principalId: parent.id, handle: 'pak-r1-fixture', authMethod: 'system' },
  );
  return {
    id,
    handle,
    token: key.fullKey,
    headers: { Authorization: `Bearer ${key.fullKey}` },
  };
}

async function rest(who: { headers: Record<string, string> }, method: string, routePath: string, body?: unknown) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...who.headers,
  };
  if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) {
    headers['Idempotency-Key'] = crypto.randomUUID();
  }
  const response = await fetch(origin + routePath, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: response.status, json, text };
}

const booted = new Set<string>();
async function mcp(who: Caller, name: string, args: Record<string, unknown> = {}) {
  const send = async (tool: string, toolArgs: Record<string, unknown>) => {
    const response = await fetch(origin + MCP_ROUTE_PATH, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${who.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool, arguments: toolArgs },
      }),
    });
    const text = await response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return {
      status: response.status,
      json,
      failed: Boolean(json?.result?.isError) || Boolean(json?.error),
      content: String(json?.result?.content?.[0]?.text ?? ''),
    };
  };
  if (!booted.has(who.id)) {
    const boot = await send('relayhall_brief_compile', { session: true });
    expect(boot.failed).toBe(false);
    booted.add(who.id);
  }
  return send(name, args);
}

function runCli(who: Caller, args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('python3', [CLI, ...args], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: cliHome,
        RELAYHALL_API_URL: origin,
        RELAYHALL_TOKEN: who.token ?? '',
        PYTHONUTF8: '1',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

let admin: Caller;
let projSteward: Caller;
let projReader: Caller;
let projWriter: Caller;
let groupStewardMember: Caller;
let reportAuthorOnly: Caller;
let taskRoleReader: Caller;
let wildcardReportHolder: Caller;
let stranger: Caller;
let connOfSteward: Caller;
let connOfStranger: Caller;

let groupId: string;
let privateProjectId: string;
let secondPrivateProjectId: string;
let sharedProjectId: string;
let groupOwnedProjectId: string;

let projectedSharedReportId: string;
let projectedPrivateReportId: string;
let sharedProjSharedReportId: string;
let sharedProjPrivateReportId: string;
let unprojectedSharedReportId: string;
let unprojectedPrivateReportId: string;
let groupProjectReportId: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mount: string, ...handlers: any[]) =>
    app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers),
  );
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  admin = await human('admin', [...SCOPES, 'services:read', 'grants:read', 'principals:read', 'root']);
  projSteward = await human();
  projReader = await human();
  projWriter = await human();
  groupStewardMember = await human();
  reportAuthorOnly = await human();
  taskRoleReader = await human();
  wildcardReportHolder = await human();
  stranger = await human();

  connOfSteward = await connector(projSteward);
  connOfStranger = await connector(stranger);

  // Create a Group principal with groupStewardMember as an active member & owner steward
  const { insertGroupRow } = require('./support/groupRows');
  groupId = await insertGroupRow(pool, { name: tag('grp') });
  await pool.query("INSERT INTO group_members(group_id,account_principal_id,source) VALUES($1,$2,'local')", [
    groupId,
    groupStewardMember.id,
  ]);
  await pool.query("INSERT INTO group_stewards(group_id,account_principal_id,role) VALUES($1,$2,'owner')", [
    groupId,
    groupStewardMember.id,
  ]);

  // Projects:
  // 1. privateProjectId owned by projSteward
  privateProjectId = (
    await pool.query(
      "INSERT INTO projects(name,description,visibility,status,owner_principal_id) VALUES($1,'Private project','private','active',$2) RETURNING id",
      [tag('priv-proj'), projSteward.id],
    )
  ).rows[0].id;

  // 2. secondPrivateProjectId owned by projSteward (for PATCH move tests)
  secondPrivateProjectId = (
    await pool.query(
      "INSERT INTO projects(name,description,visibility,status,owner_principal_id) VALUES($1,'Second private project','private','active',$2) RETURNING id",
      [tag('priv-proj2'), projSteward.id],
    )
  ).rows[0].id;

  // 3. sharedProjectId owned by projSteward
  sharedProjectId = (
    await pool.query(
      "INSERT INTO projects(name,description,visibility,status,owner_principal_id) VALUES($1,'Shared project','shared','active',$2) RETURNING id",
      [tag('shared-proj'), projSteward.id],
    )
  ).rows[0].id;

  // 4. groupOwnedProjectId owned by groupId (groupStewardMember holds owner row in group_stewards -> edit tier)
  groupOwnedProjectId = (
    await pool.query(
      "INSERT INTO projects(name,description,visibility,status,owner_principal_id) VALUES($1,'Group project','private','active',$2) RETURNING id",
      [tag('grp-proj'), groupId],
    )
  ).rows[0].id;

  // Grants:
  // - projReader gets `read` on privateProjectId
  await pool.query(
    "INSERT INTO grants(grantee_type,grantee_id,resource_type,resource_id,verb,granted_by_principal_id) VALUES('principal',$1,'project',$2,'read',$3)",
    [projReader.id, privateProjectId, projSteward.id],
  );
  // - projWriter gets `write` on privateProjectId and `read` (only!) on secondPrivateProjectId
  await pool.query(
    "INSERT INTO grants(grantee_type,grantee_id,resource_type,resource_id,verb,granted_by_principal_id) VALUES('principal',$1,'project',$2,'write',$3)",
    [projWriter.id, privateProjectId, projSteward.id],
  );
  await pool.query(
    "INSERT INTO grants(grantee_type,grantee_id,resource_type,resource_id,verb,granted_by_principal_id) VALUES('principal',$1,'project',$2,'read',$3)",
    [projWriter.id, secondPrivateProjectId, projSteward.id],
  );
  // - connOfStranger gets a direct `read` grant on privateProjectId (to prove Rule 6: Connector still fails because its Account owner `stranger` lacks Project read!)
  await pool.query(
    "INSERT INTO grants(grantee_type,grantee_id,resource_type,resource_id,verb,granted_by_principal_id) VALUES('principal',$1,'project',$2,'read',$3)",
    [connOfStranger.id, privateProjectId, projSteward.id],
  );
  // - wildcardReportHolder gets wildcard ('report', NULL, 'read') (Rule 4 / N5)
  await pool.query(
    "INSERT INTO grants(grantee_type,grantee_id,resource_type,resource_id,verb,granted_by_principal_id) VALUES('principal',$1,'report',NULL,'read',$2)",
    [wildcardReportHolder.id, admin.id],
  );

  // Seed Reports:
  // 1. projectedSharedReportId: in privateProjectId, authored by reportAuthorOnly, visibility = 'shared'
  projectedSharedReportId = (
    await pool.query(
      `INSERT INTO reports(title,content,author,author_principal_id,account_owner_principal_id,visibility,project_id,origin,status)
       VALUES($1,'Projected shared content','fixture',$2,$3,'shared',$4,'standalone','active') RETURNING id`,
      [tag('rep-proj-shared'), reportAuthorOnly.id, projSteward.id, privateProjectId],
    )
  ).rows[0].id;

  // Link a Task to projectedSharedReportId where taskRoleReader is shepherd (Rule 3)
  const linkedTaskId = (
    await pool.query(
      `INSERT INTO tasks(title,description,status,visibility,creator_principal_id,owner_principal_id,account_owner_principal_id,shepherd_principal_id,project_id)
       VALUES($1,'Linked task','in-progress','private',$2,$2,$2,$3,$4) RETURNING id`,
      [tag('tsk-linked'), projSteward.id, taskRoleReader.id, privateProjectId],
    )
  ).rows[0].id;
  await pool.query(
    `INSERT INTO task_references(task_id,kind,target_id,target_uri,label,metadata,created_by_principal_id)
     VALUES($1,'report',$2,$3,'evidence','{}'::jsonb,$4)`,
    [linkedTaskId, projectedSharedReportId, `/reports/${projectedSharedReportId}`, reportAuthorOnly.id],
  );
  await pool.query(
    'UPDATE reports SET task_ids = ARRAY[$1::uuid], source_task_id = $1, origin = $2 WHERE id = $3',
    [linkedTaskId, 'task-report', projectedSharedReportId],
  );

  // 2. projectedPrivateReportId: in privateProjectId, visibility = 'private', authored by projSteward
  projectedPrivateReportId = (
    await pool.query(
      `INSERT INTO reports(title,content,author,author_principal_id,account_owner_principal_id,visibility,project_id,origin,status)
       VALUES($1,'Projected private content','fixture',$2,$2,'private',$3,'standalone','active') RETURNING id`,
      [tag('rep-proj-priv'), projSteward.id, privateProjectId],
    )
  ).rows[0].id;

  // 3. sharedProjSharedReportId: in sharedProjectId, visibility = 'shared'
  sharedProjSharedReportId = (
    await pool.query(
      `INSERT INTO reports(title,content,author,author_principal_id,account_owner_principal_id,visibility,project_id,origin,status)
       VALUES($1,'Shared proj shared report','fixture',$2,$2,'shared',$3,'standalone','active') RETURNING id`,
      [tag('rep-sproj-shared'), projSteward.id, sharedProjectId],
    )
  ).rows[0].id;

  // 4. sharedProjPrivateReportId: in sharedProjectId, visibility = 'private'
  sharedProjPrivateReportId = (
    await pool.query(
      `INSERT INTO reports(title,content,author,author_principal_id,account_owner_principal_id,visibility,project_id,origin,status)
       VALUES($1,'Shared proj private report','fixture',$2,$2,'private',$3,'standalone','active') RETURNING id`,
      [tag('rep-sproj-priv'), projSteward.id, sharedProjectId],
    )
  ).rows[0].id;

  // 5. unprojectedSharedReportId: project_id IS NULL, visibility = 'shared'
  unprojectedSharedReportId = (
    await pool.query(
      `INSERT INTO reports(title,content,author,author_principal_id,account_owner_principal_id,visibility,project_id,origin,status)
       VALUES($1,'Unprojected shared report','fixture',$2,$2,'shared',NULL,'standalone','active') RETURNING id`,
      [tag('rep-unproj-shared'), projSteward.id],
    )
  ).rows[0].id;

  // 6. unprojectedPrivateReportId: project_id IS NULL, visibility = 'private'
  unprojectedPrivateReportId = (
    await pool.query(
      `INSERT INTO reports(title,content,author,author_principal_id,account_owner_principal_id,visibility,project_id,origin,status)
       VALUES($1,'Unprojected private report','fixture',$2,$2,'private',NULL,'standalone','active') RETURNING id`,
      [tag('rep-unproj-priv'), projSteward.id],
    )
  ).rows[0].id;

  // 7. groupProjectReportId: in groupOwnedProjectId, visibility = 'shared'
  groupProjectReportId = (
    await pool.query(
      `INSERT INTO reports(title,content,author,author_principal_id,account_owner_principal_id,visibility,project_id,origin,status)
       VALUES($1,'Group project report','fixture',$2,$2,'shared',$3,'standalone','active') RETURNING id`,
      [tag('rep-grp-proj'), projSteward.id, groupOwnedProjectId],
    )
  ).rows[0].id;
});

afterEach(() => {
  resetReportsProjectAccessOverrides();
  delete process.env.RELAYHALL_REPORTS_PROJECT_ACCESS;
  delete process.env.RELAYHALL_REPORTS_FOLLOW_PROJECTS;
});

afterAll(async () => {
  resetReportsProjectAccessOverrides();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
  fs.rmSync(cliHome, { recursive: true, force: true });
});

describe('PAK-R1 Live PostgreSQL Suite — Reports follow Projects', () => {
  test('OFF vs ON toggle: stranger reads projected shared Report when OFF and gets concealed 404 when ON', async () => {
    // OFF mode
    setReportsProjectAccessEnabled(false);
    const pointOff = await rest(stranger, 'GET', `/reports/${projectedSharedReportId}`);
    expect(pointOff.status).toBe(200);
    expect(pointOff.json?.report?.id).toBe(projectedSharedReportId);
    expect(pointOff.json?.report?.projectId).toBe(privateProjectId);
    expect(pointOff.json?.report?.project).toBe(privateProjectId);

    const listOff = await rest(stranger, 'GET', '/reports?limit=100');
    expect(listOff.status).toBe(200);
    const listOffIds = (listOff.json?.reports ?? []).map((r: any) => r.id);
    expect(listOffIds).toContain(projectedSharedReportId);

    // ON mode
    setReportsProjectAccessEnabled(true);
    const pointOn = await rest(stranger, 'GET', `/reports/${projectedSharedReportId}`);
    const absent = await rest(stranger, 'GET', `/reports/${crypto.randomUUID()}`);
    expect(pointOn.status).toBe(404);
    expect(pointOn.json).toEqual(absent.json);

    const listOn = await rest(stranger, 'GET', '/reports?limit=100');
    expect(listOn.status).toBe(200);
    const listOnIds = (listOn.json?.reports ?? []).map((r: any) => r.id);
    expect(listOnIds).not.toContain(projectedSharedReportId);
    expect(listOnIds).toContain(unprojectedSharedReportId);
    expect(listOnIds).toContain(sharedProjSharedReportId);
    expect(listOnIds).not.toContain(sharedProjPrivateReportId);
    expect(listOnIds).not.toContain(unprojectedPrivateReportId);
  });

  test('ON mode Rules 1–7: Admin, Author, Account owner, Task role holder, Wildcard report grant, Project steward, Group Project steward, and Project reader all read with list+point parity', async () => {
    setReportsProjectAccessEnabled(true);

    const allowedCallers: Array<[string, Caller, string[]]> = [
      ['Rule 1 Admin', admin, [projectedSharedReportId, projectedPrivateReportId, groupProjectReportId]],
      ['Rule 2 Author (without Project read)', reportAuthorOnly, [projectedSharedReportId]],
      ['Rule 3 Task role holder (without Project read)', taskRoleReader, [projectedSharedReportId]],
      ['Rule 4 (N5) Wildcard report grant holder', wildcardReportHolder, [projectedSharedReportId, projectedPrivateReportId, groupProjectReportId]],
      ['Rule 5 & 7 Project steward & Account owner', projSteward, [projectedSharedReportId, projectedPrivateReportId]],
      // Amendment E1006 (§3.2 rule 6): a Project reader reads every Report of the
      // Project whatever its label, the private one included.
      ['Rule 5 Project read grant holder', projReader, [projectedSharedReportId, projectedPrivateReportId]],
      ['Rule 5 Group Project steward member', groupStewardMember, [groupProjectReportId]],
    ];

    for (const [label, caller, expectedIds] of allowedCallers) {
      const listRes = await rest(caller, 'GET', '/reports?limit=100');
      expect([label, listRes.status]).toEqual([label, 200]);
      const listedIds = new Set((listRes.json?.reports ?? []).map((r: any) => r.id));
      for (const repId of expectedIds) {
        expect([label, 'in list', listedIds.has(repId)]).toEqual([label, 'in list', true]);
        const pointRes = await rest(caller, 'GET', `/reports/${repId}`);
        expect([label, 'point status', pointRes.status]).toEqual([label, 'point status', 200]);
      }
    }

    // Amendment E1006 (§3.2 rule 6): projReader reads projectedPrivateReportId
    // (visibility=private in privateProjectId) as it reads the shared one; the
    // label still closes the Report with no Project.
    const privRes = await rest(projReader, 'GET', `/reports/${projectedPrivateReportId}`);
    expect(privRes.status).toBe(200);
    expect((await rest(projReader, 'GET', `/reports/${unprojectedPrivateReportId}`)).status).toBe(404);
  });

  test('ON mode Rule 6: Connector and task-bound Agent require Account owner Project read', async () => {
    setReportsProjectAccessEnabled(true);

    // Connector of projSteward reads projectedSharedReportId
    const okConn = await rest(connOfSteward, 'GET', `/reports/${projectedSharedReportId}`);
    expect(okConn.status).toBe(200);

    // Connector of stranger is denied (404) EVEN THOUGH connOfStranger holds a direct project grant!
    const deniedConn = await rest(connOfStranger, 'GET', `/reports/${projectedSharedReportId}`);
    expect(deniedConn.status).toBe(404);

    // Task-bound Agent of connOfSteward on a Task in privateProjectId reads projectedSharedReportId (bound-task-context)
    const stewardTaskId = (
      await pool.query(
        `INSERT INTO tasks(title,description,status,visibility,creator_principal_id,owner_principal_id,account_owner_principal_id,project_id)
         VALUES($1,'Steward task','in-progress','private',$2,$3,$2,$4) RETURNING id`,
        [tag('tsk-agt-ok'), projSteward.id, connOfSteward.id, privateProjectId],
      )
    ).rows[0].id;
    const agentOk = await agent(connOfSteward, stewardTaskId);
    const okAgentPoint = await rest(agentOk, 'GET', `/reports/${projectedSharedReportId}`);
    expect(okAgentPoint.status).toBe(200);

    // Task-bound Agent of connOfStranger on a Task in privateProjectId is denied because stranger cannot read privateProjectId
    const strangerTaskId = (
      await pool.query(
        `INSERT INTO tasks(title,description,status,visibility,creator_principal_id,owner_principal_id,account_owner_principal_id,project_id)
         VALUES($1,'Stranger task','in-progress','private',$2,$3,$2,$4) RETURNING id`,
        [tag('tsk-agt-no'), stranger.id, connOfStranger.id, privateProjectId],
      )
    ).rows[0].id;
    const agentDenied = await agent(connOfStranger, strangerTaskId);
    const deniedAgentPoint = await rest(agentDenied, 'GET', `/reports/${projectedSharedReportId}`);
    expect(deniedAgentPoint.status).toBe(404);
  });

  test('Q21 ★A: reports_reader key reads all Reports when OFF and only project_id IS NULL Reports when ON', async () => {
    const readerCaller = { headers: { 'x-reports-read-key': REPORTS_READ_KEY } };

    // OFF mode: reads both projected and unprojected
    setReportsProjectAccessEnabled(false);
    const offProj = await rest(readerCaller, 'GET', `/reports/${projectedSharedReportId}`);
    expect(offProj.status).toBe(200);
    const offUnproj = await rest(readerCaller, 'GET', `/reports/${unprojectedSharedReportId}`);
    expect(offUnproj.status).toBe(200);

    // ON mode: reads unprojected (project_id IS NULL), concealed 404 on projected (project_id IS NOT NULL)
    setReportsProjectAccessEnabled(true);
    const onUnproj = await rest(readerCaller, 'GET', `/reports/${unprojectedSharedReportId}`);
    expect(onUnproj.status).toBe(200);

    const onProj = await rest(readerCaller, 'GET', `/reports/${projectedSharedReportId}`);
    expect(onProj.status).toBe(404);

    const onList = await rest(readerCaller, 'GET', '/reports?limit=100');
    expect(onList.status).toBe(200);
    const onListIds = (onList.json?.reports ?? []).map((r: any) => r.id);
    expect(onListIds).toContain(unprojectedSharedReportId);
    expect(onListIds).not.toContain(projectedSharedReportId);
    expect(onListIds).not.toContain(sharedProjSharedReportId);
  });

  test('Q14 ★A & Q13 ★A: Report filing and Project moves require Project write (concealed 404 otherwise), while Task creation stays at Project read and Task Reports inherit the Task Project', async () => {
    setReportsProjectAccessEnabled(true);

    // 1. stranger (no Project access) cannot file a Report into privateProjectId -> 404 PROJECT_NOT_FOUND
    const strangerFile = await rest(stranger, 'POST', '/reports', {
      title: 'Stranger report',
      content: 'Denied',
      project_id: privateProjectId,
    });
    expect(strangerFile.status).toBe(404);
    expect(strangerFile.json?.code).toBe('PROJECT_NOT_FOUND');

    // 2. projReader (Project read only, no write) cannot file a Report into privateProjectId -> 404 PROJECT_NOT_FOUND
    const readerFile = await rest(projReader, 'POST', '/reports', {
      title: 'Reader report',
      content: 'Denied at read tier',
      project_id: privateProjectId,
    });
    expect(readerFile.status).toBe(404);
    expect(readerFile.json?.code).toBe('PROJECT_NOT_FOUND');

    // 3. Q13 ★A: projReader CAN still create a Task in privateProjectId at Project read tier!
    const readerTask = await rest(projReader, 'POST', '/tasks', {
      title: tag('q13-task'),
      description: 'Created by Project reader',
      project: privateProjectId,
    });
    expect(readerTask.status).toBe(201);
    const storedTaskProj = (
      await pool.query('SELECT project_id FROM tasks WHERE id = $1', [readerTask.json?.task?.id])
    ).rows[0]?.project_id;
    expect(storedTaskProj).toBe(privateProjectId);

    // 4. projWriter (Project write) CAN file a Report into privateProjectId -> 201 Created
    const writerFile = await rest(projWriter, 'POST', '/reports', {
      title: tag('writer-report'),
      content: 'Allowed at write tier',
      project_id: privateProjectId,
    });
    expect(writerFile.status).toBe(201);
    const createdReportId = writerFile.json?.report?.id;
    expect(writerFile.json?.report?.projectId).toBe(privateProjectId);

    // 5. groupStewardMember (Group steward with edit tier) CAN file a Report into groupOwnedProjectId -> 201 Created
    const groupFile = await rest(groupStewardMember, 'POST', '/reports', {
      title: tag('group-writer-report'),
      content: 'Allowed via Group edit tier',
      project_id: groupOwnedProjectId,
    });
    expect(groupFile.status).toBe(201);
    expect(groupFile.json?.report?.projectId).toBe(groupOwnedProjectId);

    // 6. PATCH /reports/:id moving Report to secondPrivateProjectId (where projWriter has only `read`) -> 404 PROJECT_NOT_FOUND
    const moveDenied = await rest(projWriter, 'PATCH', `/reports/${createdReportId}`, {
      project_id: secondPrivateProjectId,
    });
    expect(moveDenied.status).toBe(404);
    expect(moveDenied.json?.code).toBe('PROJECT_NOT_FOUND');

    // 7. PATCH /reports/:id clearing project_id when author (reportAuthorOnly) does NOT hold Project write on privateProjectId -> 404 PROJECT_NOT_FOUND
    const authorStandaloneInPriv = (
      await pool.query(
        `INSERT INTO reports(title,content,author,author_principal_id,account_owner_principal_id,visibility,project_id,origin,status)
         VALUES($1,'Standalone in private project','fixture',$2,$2,'shared',$3,'api','active') RETURNING id`,
        [tag('rep-clear-deny'), reportAuthorOnly.id, privateProjectId],
      )
    ).rows[0].id;
    const clearDenied = await rest(reportAuthorOnly, 'PATCH', `/reports/${authorStandaloneInPriv}`, {
      project_id: null,
    });
    expect(clearDenied.status).toBe(404);
    expect(clearDenied.json?.code).toBe('PROJECT_NOT_FOUND');

    // 8. PATCH /reports/:id clearing project_id by projWriter (who is author of createdReportId AND holds Project write on privateProjectId) -> 200 OK
    const clearOk = await rest(projWriter, 'PATCH', `/reports/${createdReportId}`, {
      project_id: null,
    });
    expect(clearOk.status).toBe(200);
    expect(clearOk.json?.report?.projectId).toBeNull();
  });

  test('N8: TaskReportLinkService (POST /tasks/:id/report-links) and GrantListService (GET /grants) honour Project-scoped Report access', async () => {
    setReportsProjectAccessEnabled(true);

    // Create a Task owned by stranger in no Project
    const strangerTask = (
      await pool.query(
        `INSERT INTO tasks(title,description,status,visibility,creator_principal_id,owner_principal_id,account_owner_principal_id)
         VALUES($1,'Stranger link task','in-progress','private',$2,$2,$2) RETURNING id`,
        [tag('tsk-n8'), stranger.id],
      )
    ).rows[0].id;

    // stranger cannot link projectedSharedReportId (in privateProjectId) -> 404 REPORT_NOT_FOUND
    const linkDenied = await rest(stranger, 'POST', `/tasks/${strangerTask}/report-links`, {
      reportId: projectedSharedReportId,
    });
    expect(linkDenied.status).toBe(404);
    expect(linkDenied.json?.code).toBe('REPORT_NOT_FOUND');

    // projSteward CAN link projectedSharedReportId to a Task owned by projSteward -> 201
    const stewardTask = (
      await pool.query(
        `INSERT INTO tasks(title,description,status,visibility,creator_principal_id,owner_principal_id,account_owner_principal_id,project_id)
         VALUES($1,'Steward link task','in-progress','private',$2,$2,$2,$3) RETURNING id`,
        [tag('tsk-n8-ok'), projSteward.id, privateProjectId],
      )
    ).rows[0].id;
    const linkOk = await rest(projSteward, 'POST', `/tasks/${stewardTask}/report-links`, {
      reportId: projectedSharedReportId,
    });
    expect([200, 201]).toContain(linkOk.status);

    // GrantListService: GET /grants?resourceType=report&made=all returns 200 for admin
    const grantsRes = await rest(admin, 'GET', '/grants?resourceType=report&made=all');
    expect(grantsRes.status).toBe(200);
    expect(Array.isArray(grantsRes.json?.grants)).toBe(true);
  });

  test('E537 4-Plane Parity: Admin-only Reports access dry-run across REST, MCP, and CLI (including N5 wildcard & profile holders)', async () => {
    setReportsProjectAccessEnabled(true);

    // Non-admin is refused 403 on REST, MCP, and CLI
    const nonAdminRest = await rest(projReader, 'GET', '/reports/access-dry-run');
    expect(nonAdminRest.status).toBe(403);
    expect(nonAdminRest.json?.code).toBe('FORBIDDEN');

    const nonAdminMcp = await mcp(projReader, 'relayhall_reports_access_dry_run', {});
    expect(nonAdminMcp.failed).toBe(true);
    expect(nonAdminMcp.content).toContain('FORBIDDEN');

    const nonAdminCli = await runCli(projReader, ['reports', 'access-dry-run']);
    expect(nonAdminCli.status).toBe(3);
    expect(nonAdminCli.stderr).toContain('FORBIDDEN');

    // Seed an active Personality referencing projectedSharedReportId so BLOCKER-1 Personality attachment is exercised live
    const peSlug = tag('pak-r1-pe');
    await pool.query(
      `INSERT INTO personalities(slug, name, description, content)
       VALUES ($1, $2, $3, $4)`,
      [peSlug, `Personality ${peSlug}`, `References report ${projectedSharedReportId}`, `Body mentioning ${projectedSharedReportId}`],
    );

    // Admin succeeds on REST (/reports/access-dry-run and /reports/access-preview), MCP (concise + detailed), and CLI (--json + human)
    const adminRest = await rest(admin, 'GET', '/reports/access-dry-run');
    expect(adminRest.status).toBe(200);
    expect(adminRest.json?.success).toBe(true);
    expect(adminRest.json?.flagEnabled).toBe(true);
    expect(typeof adminRest.json?.generatedAt).toBe('string');
    expect(adminRest.json?.summary?.totalActiveReports).toBeGreaterThanOrEqual(6);
    expect(adminRest.json?.summary?.attachedProjectReportsCount).toBeGreaterThanOrEqual(4);
    expect(adminRest.json?.summary?.unattachedReportsCount).toBeGreaterThanOrEqual(2);
    expect(adminRest.json?.summary?.projectsWithReportsCount).toBeGreaterThanOrEqual(3);
    expect(adminRest.json?.summary?.reportsReaderRetainedCount).toBeGreaterThanOrEqual(1);
    expect(adminRest.json?.summary?.reportsReaderGatedByProjectCount).toBeGreaterThanOrEqual(3);
    expect(adminRest.json?.summary?.wildcardReportGrantsCount).toBeGreaterThanOrEqual(1);
    expect(adminRest.json?.reportsReaderImpact?.retainedUnprojectedCount).toBeGreaterThanOrEqual(1);
    expect(adminRest.json?.reportsReaderImpact?.excludedProjectedCount).toBeGreaterThanOrEqual(3);
    expect(adminRest.json?.reportsReaderImpact?.excludedReportIds).toContain(projectedSharedReportId);
    expect(adminRest.json?.reportsReaderImpact?.rule).toContain('Q21');

    // Alias /reports/access-preview returns the same canonical schema
    const previewAlias = await rest(admin, 'GET', '/reports/access-preview');
    expect(previewAlias.status).toBe(200);
    expect(previewAlias.json?.summary).toEqual(adminRest.json.summary);

    // Check perProjectImpact canonical keys
    const privProjRow = (adminRest.json?.perProjectImpact ?? []).find((p: any) => p.projectId === privateProjectId);
    expect(privProjRow).toBeDefined();
    expect(privProjRow.attachedReportCount).toBeGreaterThanOrEqual(2);
    expect(privProjRow.projectReaders).toContain(projReader.handle);
    expect(privProjRow.projectWriters).toContain(projWriter.handle);

    // Check accountImpact and connectorImpact canonical keys
    const strangerImpact = (adminRest.json?.accountImpact ?? []).find((a: any) => a.principalId === stranger.id);
    expect(strangerImpact).toBeDefined();
    expect(strangerImpact.attachedReportsReadableOff).toBeGreaterThan(strangerImpact.attachedReportsReadableOn);
    expect(strangerImpact.lostReportIds).toContain(projectedSharedReportId);

    // Check attachedProjectReports canonical keys + Personality & Project Brief attachments
    const attachedRow = (adminRest.json?.attachedProjectReports ?? []).find(
      (r: any) => r.reportId === projectedSharedReportId,
    );
    expect(attachedRow).toBeDefined();
    expect(attachedRow.accountsLosingAccess).toContain(stranger.handle);
    expect(attachedRow.attachedToPersonalities).toContain(`Personality ${peSlug}`);
    expect(attachedRow.attachedIn.some((a: any) => a.kind === 'personality')).toBe(true);
    expect(attachedRow.attachedIn.some((a: any) => a.kind === 'project-brief')).toBe(true);

    const wildcardHolders = (adminRest.json?.wildcardAndProfileHolders?.wildcardReportGrants ?? []).map(
      (g: any) => g.granteeId,
    );
    expect(wildcardHolders).toContain(wildcardReportHolder.id);

    const adminMcpConcise = await mcp(admin, 'relayhall_reports_access_dry_run', {});
    expect(adminMcpConcise.failed).toBe(false);
    expect(adminMcpConcise.content).toContain('RELAYHALL_REPORTS_PROJECT_ACCESS=on');
    expect(adminMcpConcise.content).toContain(wildcardReportHolder.handle);

    const adminMcpDetailed = await mcp(admin, 'relayhall_reports_access_dry_run', {
      response_format: 'detailed',
    });
    expect(adminMcpDetailed.failed).toBe(false);
    const mcpParsed = JSON.parse(adminMcpDetailed.content);
    expect(mcpParsed.summary).toEqual(adminRest.json.summary);

    const adminCliJson = await runCli(admin, ['reports', 'access-dry-run', '--json']);
    expect(adminCliJson.status).toBe(0);
    const cliParsed = JSON.parse(adminCliJson.stdout);
    expect(cliParsed.summary).toEqual(adminRest.json.summary);

    // BLOCKER-1: CLI human mode (without --json) renders non-zero live counts and Project/Account/Report lines
    const adminCliHuman = await runCli(admin, ['reports', 'access-dry-run']);
    expect(adminCliHuman.status).toBe(0);
    expect(adminCliHuman.stdout).toContain('Reports follow Projects dry-run (RELAYHALL_REPORTS_PROJECT_ACCESS=ON)');
    expect(adminCliHuman.stdout).not.toContain('Active Reports: 0 (attached to Project: 0');
    expect(adminCliHuman.stdout).toContain(`Wildcard grant ${wildcardReportHolder.handle}`);
    expect(adminCliHuman.stdout).toContain(`Account ${stranger.handle}:`);
    expect(adminCliHuman.stdout).toContain(`Report ${projectedSharedReportId.slice(0, 8)}`);
  });

  test('BLOCKER-2: Connector own(project) caps report:all-of-type on Project-attached Reports and admits Rule-6 Project Reports when no report selector is present', async () => {
    setReportsProjectAccessEnabled(true);

    // Create a Report in secondPrivateProjectId (owned by projSteward, visibility='shared')
    const secondProjReportId = (
      await pool.query(
        `INSERT INTO reports(title,content,author,author_principal_id,account_owner_principal_id,visibility,project_id,origin,status)
         VALUES($1,'Second project report','fixture',$2,$2,'shared',$3,'standalone','active') RETURNING id`,
        [tag('rep-p2'), projSteward.id, secondPrivateProjectId],
      )
    ).rows[0].id;

    // 1. Connector of projSteward with project: exact [privateProjectId] + report: all-of-type
    const connNarrowWithAllReports = await connector(projSteward, SCOPES, {
      scopes: 'parent',
      objects: [
        { resourceType: 'project', selectorForm: 'exact', selectorIds: [privateProjectId], verbs: ['read'] },
        { resourceType: 'report', selectorForm: 'all-of-type', selectorIds: [], verbs: ['read'] },
      ],
    });
    // Allowed on privateProjectId's Report (200) and unprojected Report (200), but DENIED (404) on secondPrivateProjectId's Report!
    expect((await rest(connNarrowWithAllReports, 'GET', `/reports/${projectedSharedReportId}`)).status).toBe(200);
    expect((await rest(connNarrowWithAllReports, 'GET', `/reports/${unprojectedSharedReportId}`)).status).toBe(200);
    expect((await rest(connNarrowWithAllReports, 'GET', `/reports/${secondProjReportId}`)).status).toBe(404);
    const list1 = await rest(connNarrowWithAllReports, 'GET', '/reports?limit=100');
    const list1Ids = (list1.json?.reports ?? []).map((r: any) => r.id);
    expect(list1Ids).toContain(projectedSharedReportId);
    expect(list1Ids).not.toContain(secondProjReportId);

    // 2. Connector of projSteward with project: exact [privateProjectId] ONLY (no report rule in own.objects)
    const connProjectOnly = await connector(projSteward, SCOPES, {
      scopes: 'parent',
      objects: [
        { resourceType: 'project', selectorForm: 'exact', selectorIds: [privateProjectId], verbs: ['read'] },
      ],
    });
    // Allowed on privateProjectId's shared and (amendment E1006) private Reports (200), and denied on secondPrivateProjectId's Report (404)!
    expect((await rest(connProjectOnly, 'GET', `/reports/${projectedSharedReportId}`)).status).toBe(200);
    expect((await rest(connProjectOnly, 'GET', `/reports/${projectedPrivateReportId}`)).status).toBe(200);
    expect((await rest(connProjectOnly, 'GET', `/reports/${secondProjReportId}`)).status).toBe(404);
  });

  test('BLOCKER-3: Archived Project (§3.2:292) preserves list and point-read parity for Project-attached Reports', async () => {
    setReportsProjectAccessEnabled(true);

    const archivedProjId = (
      await pool.query(
        "INSERT INTO projects(name,description,visibility,status,owner_principal_id) VALUES($1,'Archived project','private','archived',$2) RETURNING id",
        [tag('arch-proj'), projSteward.id],
      )
    ).rows[0].id;
    await pool.query(
      "INSERT INTO grants(grantee_type,grantee_id,resource_type,resource_id,verb,granted_by_principal_id) VALUES('principal',$1,'project',$2,'read',$3)",
      [projReader.id, archivedProjId, projSteward.id],
    );
    const archivedProjReportId = (
      await pool.query(
        `INSERT INTO reports(title,content,author,author_principal_id,account_owner_principal_id,visibility,project_id,origin,status)
         VALUES($1,'Archived project report','fixture',$2,$2,'shared',$3,'standalone','active') RETURNING id`,
        [tag('rep-arch-proj'), reportAuthorOnly.id, archivedProjId],
      )
    ).rows[0].id;

    // Both point read and list read succeed for projReader (200) and refuse stranger (404)
    const pointReader = await rest(projReader, 'GET', `/reports/${archivedProjReportId}`);
    expect(pointReader.status).toBe(200);
    const listReader = await rest(projReader, 'GET', '/reports?limit=100');
    expect((listReader.json?.reports ?? []).map((r: any) => r.id)).toContain(archivedProjReportId);

    const pointStranger = await rest(stranger, 'GET', `/reports/${archivedProjReportId}`);
    expect(pointStranger.status).toBe(404);
  });

  test('BLOCKER-4: AccessExplorerService nominates Project stewards, Group Project members, Project grantees, and bound Agents on a private Project Report with boardWide.readableByEveryAuthenticatedPrincipal=false', async () => {
    setReportsProjectAccessEnabled(true);

    // 1. Private Project Report (projectedSharedReportId in privateProjectId)
    const expPriv = await rest(admin, 'GET', `/access-explorer/objects/report/${projectedSharedReportId}`);
    expect(expPriv.status).toBe(200);
    const explorer = expPriv.json?.explorer;
    expect(explorer?.projection).toBe('root');
    expect(explorer?.boardWide?.readableByEveryAuthenticatedPrincipal).toBe(false);

    const holderMap = new Map<string, string[]>(
      (explorer?.holders ?? []).map((h: any) => [h.principalId, (h.actions ?? []).map((a: any) => a.action)]),
    );
    // Project steward, Project reader (via project grant), Report author, Task role holder, and wildcard report holder are all nominated and hold read
    expect(holderMap.get(projSteward.id)).toContain('read');
    expect(holderMap.get(projReader.id)).toContain('read');
    expect(holderMap.get(reportAuthorOnly.id)).toContain('read');
    expect(holderMap.get(taskRoleReader.id)).toContain('read');
    expect(holderMap.get(wildcardReportHolder.id)).toContain('read');
    // Stranger is not a reader
    expect(holderMap.get(stranger.id) ?? []).not.toContain('read');

    // Check that projReader's read source is 'project-report-read'
    const projReaderHolder = (explorer?.holders ?? []).find((h: any) => h.principalId === projReader.id);
    const projReaderRead = (projReaderHolder?.actions ?? []).find((a: any) => a.action === 'read');
    expect(projReaderRead?.sources).toContain('project-report-read');

    // 2. Group-owned Project Report (groupProjectReportId in groupOwnedProjectId)
    const expGrp = await rest(admin, 'GET', `/access-explorer/objects/report/${groupProjectReportId}`);
    expect(expGrp.status).toBe(200);
    const grpExplorer = expGrp.json?.explorer;
    expect(grpExplorer?.boardWide?.readableByEveryAuthenticatedPrincipal).toBe(false);
    expect(grpExplorer?.projectOwner?.principalId).toBe(groupId);
    const grpHolderMap = new Map<string, string[]>(
      (grpExplorer?.holders ?? []).map((h: any) => [h.principalId, (h.actions ?? []).map((a: any) => a.action)]),
    );
    expect(grpHolderMap.get(groupStewardMember.id)).toContain('read');

    // 3. Shared Project Report (sharedProjSharedReportId in sharedProjectId) has boardWide.readableByEveryAuthenticatedPrincipal=true
    const expShared = await rest(admin, 'GET', `/access-explorer/objects/report/${sharedProjSharedReportId}`);
    expect(expShared.status).toBe(200);
    expect(expShared.json?.explorer?.boardWide?.readableByEveryAuthenticatedPrincipal).toBe(true);
  });
});

}
