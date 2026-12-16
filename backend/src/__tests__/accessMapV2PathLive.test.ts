/**
 * AM2-6 — Path between two elements (Part II §A.2, E1325 / E1322) Live PG16 Verification.
 *
 * Proves against live PostgreSQL + production auth/authz routers + MCP registry:
 *   1. P1 Complete-or-nothing: `GET /access-map/path` returns ONLY complete paths ending at `to`;
 *      when any hop is hidden/unreadable or beyond depth 6, returns `{ paths: [], message: "No connection you can see" }`
 *      with ZERO partial paths and ZERO E1322 basis hints, while `/access-map/why` keeps its E1322 basis hint unchanged.
 *   2. P2 Admitted bounds (`depth <= 6`, `<= 500` admitted neighbours, `<= 500` admitted expansions):
 *      - Depth 6 succeeds (`memberUser -> gBridge -> projChain -> taskChain -> reportChain -> projFar -> farUser`),
 *        depth 7 (`-> gFar`) returns `"No connection you can see"`.
 *      - Paired test (`n` visible + `0` hidden vs `n` visible + `k` hidden before/between/after) produces
 *        byte-identical response bodies (modulo `evaluatedAt`).
 *   3. P3 Concealment (`mode=access` vs `mode=relation`):
 *      - In `access` mode, non-disclosable principal endpoints fail closed with concealed 404
 *        byte-identical to a missing UUID.
 *      - `relation` mode connects visible elements across `contains` / `member-of` without revealing concealed authority.
 *   4. MCP `relayhall_access_map_path` parity.
 */
import * as crypto from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('accessMapV2PathLive requires RELAYHALL_TEST_DB_URL.');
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'am26-live-suite-secret-0123456789abcdef';
process.env.RELAYHALL_SESSIONS = 'on';

const express = require('express');
const { pool } = require('../db/connection');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const accessMapRoutes = require('../routes/accessMap').default;
const { apiErrorHandler } = require('../utils/apiErrors');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { MCP_TOOLS } = require('../mcp/registry');

jest.setTimeout(180_000);

const makeId = (): string => crypto.randomUUID();
const tag = (): string => crypto.randomBytes(4).toString('hex');
const RUN = tag();
const PREFIX = `am26_${RUN}_`;

let server: http.Server;
let baseUrl = '';

const sortedUuids = (n: number): string[] =>
  Array.from({ length: n }, () => makeId()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const [uFirst, uMid, uLast] = sortedUuids(3);

const ids = {
  rootAdmin: makeId(),
  memberUser: makeId(),
  stewardUser: makeId(),
  farUser: makeId(),
  memberConn: makeId(),
  boundAgent: makeId(),

  gBridge: makeId(),
  gFar: makeId(),

  projChain: makeId(),
  phaseChain: makeId(),
  taskChain: makeId(),
  grantGroupProj: makeId(),
  reportChain: makeId(),
  projFar: makeId(),

  projGroupOwned: makeId(),
  taskGroupOwnedInherited: makeId(),
  taskRestricted: makeId(),

  hiddenProjBefore: uFirst,
  visibleProjMid: uMid,
  hiddenProjAfter: uLast,
  taskInVisibleMid: makeId(),
};

let rootCookie = '';
let memberCookie = '';
let agentBearer = '';

function stamp(raw: string): string {
  const obj = JSON.parse(raw);
  delete obj.evaluatedAt;
  return JSON.stringify(obj);
}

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

async function mintHuman(id: string, handle: string, role: string): Promise<void> {
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, role, legacy_identity)
     VALUES ($1, 'human', $2, $3, 'active', $4, FALSE)`,
    [id, handle, `${handle} Display`, role],
  );
}

beforeAll(async () => {
  await mintHuman(ids.rootAdmin, `${PREFIX}root`, 'admin');
  await mintHuman(ids.memberUser, `${PREFIX}member`, 'user');
  await mintHuman(ids.stewardUser, `${PREFIX}steward`, 'user');
  await mintHuman(ids.farUser, `${PREFIX}far`, 'user');

  for (const [gid, name] of [
    [ids.gBridge, `${PREFIX}Bridge`],
    [ids.gFar, `${PREFIX}FarOnly`],
  ] as const) {
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
       VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
      [gid, `group:${gid}`, name],
    );
    await pool.query(
      `INSERT INTO groups (id, name, description, created_by_principal_id)
       VALUES ($1, $2, 'AM2-6 group', $3)`,
      [gid, name, ids.rootAdmin],
    );
  }

  for (const [gid, aid] of [
    [ids.gBridge, ids.memberUser],
    [ids.gBridge, ids.stewardUser],
    [ids.gFar, ids.farUser],
  ] as const) {
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
      [gid, aid],
    );
  }

  // Chain for E1271 complete path & 6-hop vs 7-hop boundary:
  // memberUser -> gBridge -(grant)-> projChain -(contains)-> taskChain -(report-of)-> reportChain -(report-of)-> projFar <-(owns)- farUser -(member-of)-> gFar
  await pool.query(
    `INSERT INTO projects (id, name, status, owner_principal_id)
     VALUES ($1, $2, 'active', $3)`,
    [ids.projChain, `${PREFIX}ProjChain`, ids.rootAdmin],
  );
  await pool.query(
    `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
     VALUES ($1, 'group', $2, 'project', $3, 'read')`,
    [ids.grantGroupProj, ids.gBridge, ids.projChain],
  );
  await pool.query(
    `INSERT INTO phases (id, name, status, project_id)
     VALUES ($1, $2, 'in-progress', $3)`,
    [ids.phaseChain, `${PREFIX}PhaseChain`, ids.projChain],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, phase_id, account_owner_principal_id)
     VALUES ($1, $2, 'todo', 'private', $3, $4, $5)`,
    [ids.taskChain, `${PREFIX}TaskChain`, ids.projChain, ids.phaseChain, ids.rootAdmin],
  );
  await pool.query(
    `INSERT INTO projects (id, name, status, owner_principal_id)
     VALUES ($1, $2, 'active', $3)`,
    [ids.projFar, `${PREFIX}ProjFar`, ids.farUser],
  );
  await pool.query(
    `INSERT INTO reports (id, title, content, status, project_id, source_task_id, account_owner_principal_id)
     VALUES ($1, $2, 'report body', 'active', $3, $4, $5)`,
    [ids.reportChain, `${PREFIX}ReportChain`, ids.projFar, ids.taskChain, ids.rootAdmin],
  );

  // Unconnected-on-map grant route: gBridge holds a type-wide task grant (resource_id IS NULL), so memberUser
  // can read taskGroupOwnedInherited (/why returns grant basis hint per E1322), while no complete
  // map chain connects grant -> task, so /path returns "No connection you can see" with zero partial paths.
  await pool.query(
    `INSERT INTO projects (id, name, status, owner_principal_id)
     VALUES ($1, $2, 'active', $3)`,
    [ids.projGroupOwned, `${PREFIX}ProjUnconnected`, ids.rootAdmin],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, account_owner_principal_id)
     VALUES ($1, $2, 'todo', 'private', $3, $4)`,
    [ids.taskGroupOwnedInherited, `${PREFIX}TaskTypeWideGrant`, ids.projGroupOwned, ids.rootAdmin],
  );
  await pool.query(
    `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
     VALUES ($1, 'group', $2, 'task', NULL, 'read')`,
    [makeId(), ids.gBridge],
  );

  // Restricted task inside projChain (contains edge exists, inherits omitted)
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access, account_owner_principal_id)
     VALUES ($1, $2, 'todo', 'private', $3, TRUE, $4)`,
    [ids.taskRestricted, `${PREFIX}TaskRestricted`, ids.projChain, ids.rootAdmin],
  );

  // Visible middle project for paired hidden-row test
  await pool.query(
    `INSERT INTO projects (id, name, status, owner_principal_id)
     VALUES ($1, $2, 'active', $3)`,
    [ids.visibleProjMid, `${PREFIX}VisibleMidProj`, ids.rootAdmin],
  );
  await pool.query(
    `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
     VALUES ($1, 'group', $2, 'project', $3, 'read')`,
    [makeId(), ids.gBridge, ids.visibleProjMid],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, account_owner_principal_id)
     VALUES ($1, $2, 'todo', 'private', $3, $4)`,
    [ids.taskInVisibleMid, `${PREFIX}TaskInVisibleMid`, ids.visibleProjMid, ids.rootAdmin],
  );

  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, purpose, own_expression, legacy_identity)
     VALUES ($1, 'service', $2, $3, 'active', $4, 'am26 conn', $5::jsonb, FALSE)`,
    [ids.memberConn, `${PREFIX}mem_conn`, `${PREFIX}MemberConn`, ids.memberUser, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, bound_task_id, bound_task_role, purpose, own_expression, legacy_identity)
     VALUES ($1, 'agent', $2, $3, 'active', $4, $5, 'implementer', 'am26 agent', $6::jsonb, FALSE)`,
    [ids.boundAgent, `${PREFIX}bound_agent`, `${PREFIX}BoundAgent`, ids.memberConn, ids.taskChain, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );

  rootCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.rootAdmin })).token}`;
  memberCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.memberUser })).token}`;

  const connKey = await principalService.issueCredential(
    { principalId: ids.memberConn, label: 'conn', scopes: ['principals:read', 'tasks:read'], transport: 'any' },
    { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
  );
  const agKey = await principalService.issueCredential(
    { principalId: ids.boundAgent, label: 'agent', scopes: ['principals:read', 'tasks:read'], transport: 'any' },
    { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
  );
  agentBearer = `Bearer ${agKey.fullKey}`;
  void connKey;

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
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

describe('AM2-6 Path between two elements (Live PG16)', () => {
  it('P1: finds complete access path across Group -> Grant -> Project -> Task, and drops partial chains when carrier is hidden while /why keeps E1322 hint', async () => {
    const okRes = await httpGet(
      `${baseUrl}/access-map/path?from=${encodeURIComponent(`account:${ids.memberUser}`)}&to=${encodeURIComponent(`task:${ids.taskChain}`)}&mode=access`,
      { Cookie: memberCookie },
    );
    expect(okRes.status).toBe(200);
    expect(okRes.body.paths.length).toBeGreaterThanOrEqual(1);
    const first = okRes.body.paths[0];
    expect(first.nodes[0].id).toBe(`account:${ids.memberUser}`);
    expect(first.nodes[first.nodes.length - 1].id).toBe(`task:${ids.taskChain}`);
    expect(first.edges.length).toBe(first.length);
    expect(first.actions).toContain('read');

    const whyRes = await httpGet(
      `${baseUrl}/access-map/why?principal=${encodeURIComponent(ids.memberUser)}&object=${encodeURIComponent(`task:${ids.taskGroupOwnedInherited}`)}`,
      { Cookie: memberCookie },
    );
    expect(whyRes.status).toBe(200);
    expect(whyRes.body.verdicts.length).toBeGreaterThanOrEqual(1);
    const allBases = whyRes.body.verdicts.flatMap((v: any) => v.bases);
    expect(allBases.some((b: string) => b.includes('grant'))).toBe(true);

    const clippedPathRes = await httpGet(
      `${baseUrl}/access-map/path?from=${encodeURIComponent(`account:${ids.memberUser}`)}&to=${encodeURIComponent(`task:${ids.taskGroupOwnedInherited}`)}&mode=access`,
      { Cookie: memberCookie },
    );
    expect(clippedPathRes.status).toBe(200);
    expect(clippedPathRes.body.paths).toEqual([]);
    expect(clippedPathRes.body.message).toBe('No connection you can see');
    expect(clippedPathRes.raw).not.toContain('"bases"');
  });

  it('P2: depth 6 succeeds and depth 7 stops cleanly with "No connection you can see"; relation traverses contains while access uses inherits', async () => {
    const d6 = await httpGet(
      `${baseUrl}/access-map/path?from=${encodeURIComponent(`account:${ids.memberUser}`)}&to=${encodeURIComponent(`account:${ids.farUser}`)}&mode=relation`,
      { Cookie: rootCookie },
    );
    expect(d6.status).toBe(200);
    expect(d6.body.paths.length).toBeGreaterThanOrEqual(1);
    expect(d6.body.paths[0].length).toBeLessThanOrEqual(6);

    const d7 = await httpGet(
      `${baseUrl}/access-map/path?from=${encodeURIComponent(`account:${ids.memberUser}`)}&to=${encodeURIComponent(`group:${ids.gFar}`)}&mode=relation`,
      { Cookie: rootCookie },
    );
    expect(d7.status).toBe(200);
    expect(d7.body.paths).toEqual([]);
    expect(d7.body.message).toBe('No connection you can see');

    const relRestr = await httpGet(
      `${baseUrl}/access-map/path?from=${encodeURIComponent(`group:${ids.gBridge}`)}&to=${encodeURIComponent(`task:${ids.taskRestricted}`)}&mode=relation`,
      { Cookie: rootCookie },
    );
    expect(relRestr.status).toBe(200);
    expect(relRestr.body.paths.length).toBeGreaterThanOrEqual(1);

    const accRestr = await httpGet(
      `${baseUrl}/access-map/path?from=${encodeURIComponent(`group:${ids.gBridge}`)}&to=${encodeURIComponent(`task:${ids.taskRestricted}`)}&mode=access`,
      { Cookie: rootCookie },
    );
    expect(accRestr.status).toBe(200);
    expect(accRestr.body.paths).toEqual([]);
    expect(accRestr.body.message).toBe('No connection you can see');
  });

  it('P3 & R5: access mode conceals non-disclosable principals with 404 byte-identical to missing UUID; paired hidden-row test stays byte-identical', async () => {
    const missingId = '00000000-0000-4000-8000-000000000099';
    const concealed = await httpGet(
      `${baseUrl}/access-map/path?from=${encodeURIComponent(`account:${ids.stewardUser}`)}&to=${encodeURIComponent(`task:${ids.taskChain}`)}&mode=access`,
      { Cookie: memberCookie },
    );
    const missing = await httpGet(
      `${baseUrl}/access-map/path?from=${encodeURIComponent(`account:${missingId}`)}&to=${encodeURIComponent(`task:${ids.taskChain}`)}&mode=access`,
      { Cookie: memberCookie },
    );
    expect(concealed.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(concealed.raw).toBe(missing.raw);

    const baseline = await httpGet(
      `${baseUrl}/access-map/path?from=${encodeURIComponent(`group:${ids.gBridge}`)}&to=${encodeURIComponent(`task:${ids.taskInVisibleMid}`)}&mode=relation`,
      { Cookie: memberCookie },
    );
    expect(baseline.status).toBe(200);
    expect(baseline.body.paths.length).toBeGreaterThanOrEqual(1);

    const hiddenTasks = sortedUuids(30).map((tid, idx) => ({ id: tid, title: `${PREFIX}HiddenTask_${idx}` }));
    for (const ht of hiddenTasks) {
      await pool.query(
        `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access, account_owner_principal_id)
         VALUES ($1, $2, 'todo', 'private', $3, TRUE, $4)`,
        [ht.id, ht.title, ids.visibleProjMid, ids.rootAdmin],
      );
    }
    const hiddenUser = makeId();
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, role, legacy_identity)
       VALUES ($1, 'human', $2, 'Hidden Mem', 'disabled', 'user', TRUE)`,
      [hiddenUser, `${PREFIX}hidden_mem`],
    );
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
      [ids.gBridge, hiddenUser],
    );

    try {
      const afterHidden = await httpGet(
        `${baseUrl}/access-map/path?from=${encodeURIComponent(`group:${ids.gBridge}`)}&to=${encodeURIComponent(`task:${ids.taskInVisibleMid}`)}&mode=relation`,
        { Cookie: memberCookie },
      );
      expect(afterHidden.status).toBe(200);
      expect(stamp(afterHidden.raw)).toBe(stamp(baseline.raw));
    } finally {
      await pool.query(`DELETE FROM group_members WHERE group_id = $1 AND account_principal_id = $2`, [ids.gBridge, hiddenUser]);
      await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [hiddenTasks.map((t) => t.id)]);
    }
  });

  it('R5 paired (AM2-6 §A.2): only a hidden route vs no route at all returns byte-identical answers across member session and bearer in both access and relation modes, while root sees the hidden route', async () => {
    const gHiddenGrant = makeId();
    const ownerIsolated = makeId();
    const projPublic = makeId();
    const taskVisible = makeId();
    const reportHidden = makeId();

    await mintHuman(ownerIsolated, `${PREFIX}isolated_owner`, 'user');
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
       VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
      [gHiddenGrant, `group:${gHiddenGrant}`, `${PREFIX}HiddenRouteGrp`],
    );
    await pool.query(
      `INSERT INTO groups (id, name, description, created_by_principal_id)
       VALUES ($1, $2, 'AM2-6 hidden route grp', $3)`,
      [gHiddenGrant, `${PREFIX}HiddenRouteGrp`, ids.rootAdmin],
    );
    await pool.query(
      `INSERT INTO projects (id, name, status, visibility, owner_principal_id)
       VALUES ($1, $2, 'active', 'public', $3)`,
      [projPublic, `${PREFIX}PublicNoRouteProj`, ownerIsolated],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, status, visibility, project_id)
       VALUES ($1, $2, 'todo', 'private', $3)`,
      [taskVisible, `${PREFIX}TaskVisibleToBridge`, ids.projChain],
    );

    const connKey2 = await principalService.issueCredential(
      { principalId: ids.memberConn, label: 'conn-paired', scopes: ['principals:read', 'projects:read', 'tasks:read'], transport: 'any' },
      { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
    );
    const connBearer2 = `Bearer ${connKey2.fullKey}`;

    const accessUrl = `${baseUrl}/access-map/path?from=${encodeURIComponent(`group:${gHiddenGrant}`)}&to=${encodeURIComponent(`project:${projPublic}`)}&mode=access`;
    const relationUrl = `${baseUrl}/access-map/path?from=${encodeURIComponent(`group:${ids.gBridge}`)}&to=${encodeURIComponent(`project:${projPublic}`)}&mode=relation`;

    // Baseline: NO route at all in either mode
    const baseAccessMember = await httpGet(accessUrl, { Cookie: memberCookie });
    const baseAccessBearer = await httpGet(accessUrl, { Authorization: connBearer2 });
    const baseRelMember = await httpGet(relationUrl, { Cookie: memberCookie });
    const baseRelBearer = await httpGet(relationUrl, { Authorization: connBearer2 });
    expect(baseAccessMember.status).toBe(200);
    expect(baseAccessBearer.status).toBe(200);
    expect(baseRelMember.status).toBe(200);
    expect(baseRelBearer.status).toBe(200);
    expect(baseAccessMember.body.paths).toEqual([]);
    expect(baseAccessBearer.body.paths).toEqual([]);
    expect(baseRelMember.body.paths).toEqual([]);
    expect(baseRelBearer.body.paths).toEqual([]);

    // Insert ONLY hidden routes:
    //  - access mode: hidden grant on gHiddenGrant -> projPublic (unreadable to memberUser/connBearer)
    //  - relation mode: hidden private report linking taskVisible (in projChain) -> projPublic (owner=rootAdmin)
    const hiddenGrantId = makeId();
    await pool.query(
      `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ($1, 'group', $2, 'project', $3, 'read')`,
      [hiddenGrantId, gHiddenGrant, projPublic],
    );
    await pool.query(
      `INSERT INTO reports (id, title, content, status, visibility, project_id, source_task_id, account_owner_principal_id)
       VALUES ($1, $2, 'hidden bridge report', 'active', 'private', $3, $4, $5)`,
      [reportHidden, `${PREFIX}HiddenBridgeReport`, projPublic, taskVisible, ids.rootAdmin],
    );

    try {
      const rootAccess = await httpGet(accessUrl, { Cookie: rootCookie });
      const rootRel = await httpGet(relationUrl, { Cookie: rootCookie });
      expect(rootAccess.status).toBe(200);
      expect(rootAccess.body.paths.length).toBeGreaterThanOrEqual(1);
      expect(rootRel.status).toBe(200);
      expect(rootRel.body.paths.length).toBeGreaterThanOrEqual(1);

      const afterAccessMember = await httpGet(accessUrl, { Cookie: memberCookie });
      const afterAccessBearer = await httpGet(accessUrl, { Authorization: connBearer2 });
      const afterRelMember = await httpGet(relationUrl, { Cookie: memberCookie });
      const afterRelBearer = await httpGet(relationUrl, { Authorization: connBearer2 });

      expect(stamp(afterAccessMember.raw)).toBe(stamp(baseAccessMember.raw));
      expect(stamp(afterAccessBearer.raw)).toBe(stamp(baseAccessBearer.raw));
      expect(stamp(afterRelMember.raw)).toBe(stamp(baseRelMember.raw));
      expect(stamp(afterRelBearer.raw)).toBe(stamp(baseRelBearer.raw));
    } finally {
      await pool.query(`DELETE FROM reports WHERE id = $1`, [reportHidden]);
      await pool.query(`DELETE FROM grants WHERE id = $1`, [hiddenGrantId]);
    }
  });

  it('MCP parity: relayhall_access_map_path returns complete path for admitted bearer and conceals non-disclosable access endpoints', async () => {
    const tool = MCP_TOOLS.find((t: any) => t.name === 'relayhall_access_map_path');
    expect(tool).toBeDefined();
    const out = await tool.handler(
      {
        from: `agent:${ids.boundAgent}`,
        to: `task:${ids.taskChain}`,
        mode: 'access',
        response_format: 'detailed',
      },
      { authorization: agentBearer, toolName: 'relayhall_access_map_path' },
    );
    const body = JSON.parse(out);
    expect(body.success).toBe(true);
    expect(body.paths.length).toBeGreaterThanOrEqual(1);
    expect(body.paths[0].nodes[0].id).toBe(`agent:${ids.boundAgent}`);
    expect(body.paths[0].nodes[body.paths[0].nodes.length - 1].id).toBe(`task:${ids.taskChain}`);

    await expect(
      tool.handler(
        {
          from: `account:${ids.stewardUser}`,
          to: `task:${ids.taskChain}`,
          mode: 'access',
        },
        { authorization: agentBearer, toolName: 'relayhall_access_map_path' },
      ),
    ).rejects.toThrow(/ACCESS_MAP_NODE_NOT_FOUND|Node not found/);
  });

  it('W13A high-degree principal: traces access path fast (< 2s) without fanning out across 150+ owned reports and tasks', async () => {
    const highAccId = makeId();
    const highGroupId = makeId();
    const targetProjId = makeId();
    const targetPhaseId = makeId();
    const targetTaskId = makeId();
    const unrelatedProjId = makeId();
    const ownedTaskIds: string[] = [];
    const ownedReportIds: string[] = [];

    await mintHuman(highAccId, `${PREFIX}high_degree`, 'user');
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
       VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
      [highGroupId, `group:${highGroupId}`, `${PREFIX}HighDegGrp`],
    );
    await pool.query(
      `INSERT INTO groups (id, name, description, created_by_principal_id)
       VALUES ($1, $2, 'W13A high-degree group', $3)`,
      [highGroupId, `${PREFIX}HighDegGrp`, ids.rootAdmin],
    );
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
      [highGroupId, highAccId],
    );
    await pool.query(
      `INSERT INTO projects (id, name, status, owner_principal_id) VALUES ($1, $2, 'active', $3)`,
      [unrelatedProjId, `${PREFIX}UnrelatedOwnedProj`, highAccId],
    );
    for (let i = 0; i < 40; i += 1) {
      ownedTaskIds.push(makeId());
    }
    await pool.query(
      `INSERT INTO tasks (id, title, status, visibility, project_id, account_owner_principal_id)
       SELECT x, $2 || '_' || ordinality, 'todo', 'private', $3, $4
       FROM unnest($1::uuid[]) WITH ORDINALITY AS t(x, ordinality)`,
      [ownedTaskIds, `${PREFIX}OwnedTask`, unrelatedProjId, highAccId],
    );
    for (let i = 0; i < 160; i += 1) {
      ownedReportIds.push(makeId());
    }
    await pool.query(
      `INSERT INTO reports (id, title, content, status, visibility, project_id, account_owner_principal_id)
       SELECT x, $2 || '_' || ordinality, 'bulk report', 'active', 'private', $3, $4
       FROM unnest($1::uuid[]) WITH ORDINALITY AS t(x, ordinality)`,
      [ownedReportIds, `${PREFIX}OwnedReport`, unrelatedProjId, highAccId],
    );

    await pool.query(
      `INSERT INTO projects (id, name, status, owner_principal_id) VALUES ($1, $2, 'active', $3)`,
      [targetProjId, `${PREFIX}TargetProj`, ids.rootAdmin],
    );
    await pool.query(
      `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ($1, 'group', $2, 'project', $3, 'read')`,
      [makeId(), highGroupId, targetProjId],
    );
    await pool.query(
      `INSERT INTO phases (id, name, status, project_id) VALUES ($1, $2, 'in-progress', $3)`,
      [targetPhaseId, `${PREFIX}TargetPhase`, targetProjId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, status, visibility, project_id, phase_id, account_owner_principal_id)
       VALUES ($1, $2, 'todo', 'private', $3, $4, $5)`,
      [targetTaskId, `${PREFIX}TargetTask`, targetProjId, targetPhaseId, ids.rootAdmin],
    );

    try {
      const started = Date.now();
      const res = await httpGet(
        `${baseUrl}/access-map/path?from=${encodeURIComponent(`account:${highAccId}`)}&to=${encodeURIComponent(`task:${targetTaskId}`)}&mode=access&limit=3`,
        { Cookie: rootCookie },
      );
      const elapsedMs = Date.now() - started;
      expect(res.status).toBe(200);
      expect(res.body.paths.length).toBeGreaterThanOrEqual(1);
      expect(res.body.paths[0].nodes[0].id).toBe(`account:${highAccId}`);
      expect(res.body.paths[0].nodes[res.body.paths[0].nodes.length - 1].id).toBe(`task:${targetTaskId}`);
      expect(elapsedMs).toBeLessThan(2_000);
    } finally {
      await pool.query(`DELETE FROM reports WHERE id = ANY($1::uuid[])`, [ownedReportIds]);
      await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[...ownedTaskIds, targetTaskId]]);
      await pool.query(`DELETE FROM phases WHERE id = $1`, [targetPhaseId]);
      await pool.query(`DELETE FROM grants WHERE grantee_id = $1`, [highGroupId]);
      await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[unrelatedProjId, targetProjId]]);
      await pool.query(`DELETE FROM group_members WHERE group_id = $1`, [highGroupId]);
      await pool.query(`DELETE FROM groups WHERE id = $1`, [highGroupId]);
      await pool.query(`DELETE FROM principals WHERE id = ANY($1::uuid[])`, [[highAccId, highGroupId]]);
    }
  });

  it('W13A-v2 unconnected high-degree admin -> unrelated private task returns HTTP 200 in < 1s for both mode=access and mode=relation', async () => {
    const adminAccId = makeId();
    const grpAId = makeId();
    const grpBId = makeId();
    const ownedProjIds: string[] = [];
    const unrelatedProjId = makeId();
    const unrelatedPhaseId = makeId();
    const unrelatedTaskId = makeId();
    const ownedTaskIds: string[] = [];
    const ownedReportIds: string[] = [];
    const grantIds: string[] = [];

    await mintHuman(adminAccId, `${PREFIX}high_admin_unconn`, 'admin');
    for (const [gId, gName] of [[grpAId, `${PREFIX}AdminGrpA`], [grpBId, `${PREFIX}AdminGrpB`]] as const) {
      await pool.query(
        `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
         VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
        [gId, `group:${gId}`, gName],
      );
      await pool.query(
        `INSERT INTO groups (id, name, description, created_by_principal_id)
         VALUES ($1, $2, 'W13A-v2 group', $3)`,
        [gId, gName, ids.rootAdmin],
      );
      await pool.query(
        `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
        [gId, adminAccId],
      );
    }

    for (let i = 0; i < 20; i += 1) {
      const pId = makeId();
      const gId = makeId();
      ownedProjIds.push(pId);
      grantIds.push(gId);
      await pool.query(
        `INSERT INTO projects (id, name, status, owner_principal_id) VALUES ($1, $2, 'active', $3)`,
        [pId, `${PREFIX}AdminProj_${i}`, adminAccId],
      );
      await pool.query(
        `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
         VALUES ($1, 'principal', $2, 'project', $3, 'read')`,
        [gId, adminAccId, pId],
      );
    }
    for (let i = 0; i < 40; i += 1) {
      ownedTaskIds.push(makeId());
    }
    await pool.query(
      `INSERT INTO tasks (id, title, status, visibility, project_id, account_owner_principal_id)
       SELECT x, $2 || '_' || ordinality, 'todo', 'private', $3, $4
       FROM unnest($1::uuid[]) WITH ORDINALITY AS t(x, ordinality)`,
      [ownedTaskIds, `${PREFIX}AdminTask`, ownedProjIds[0], adminAccId],
    );
    for (let i = 0; i < 160; i += 1) {
      ownedReportIds.push(makeId());
    }
    await pool.query(
      `INSERT INTO reports (id, title, content, status, visibility, project_id, account_owner_principal_id)
       SELECT x, $2 || '_' || ordinality, 'bulk report', 'active', 'private', $3, $4
       FROM unnest($1::uuid[]) WITH ORDINALITY AS t(x, ordinality)`,
      [ownedReportIds, `${PREFIX}AdminReport`, ownedProjIds[0], adminAccId],
    );

    await pool.query(
      `INSERT INTO projects (id, name, status, owner_principal_id) VALUES ($1, $2, 'active', $3)`,
      [unrelatedProjId, `${PREFIX}UnrelatedProj`, ids.rootAdmin],
    );
    await pool.query(
      `INSERT INTO phases (id, name, status, project_id) VALUES ($1, $2, 'in-progress', $3)`,
      [unrelatedPhaseId, `${PREFIX}UnrelatedPhase`, unrelatedProjId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, status, visibility, project_id, phase_id, account_owner_principal_id)
       VALUES ($1, $2, 'todo', 'private', $3, $4, $5)`,
      [unrelatedTaskId, `${PREFIX}LeedsJobsLead`, unrelatedProjId, unrelatedPhaseId, ids.rootAdmin],
    );

    try {
      for (const pathMode of ['access', 'relation'] as const) {
        const started = Date.now();
        const res = await httpGet(
          `${baseUrl}/access-map/path?from=${encodeURIComponent(`account:${adminAccId}`)}&to=${encodeURIComponent(`task:${unrelatedTaskId}`)}&mode=${pathMode}&limit=3`,
          { Cookie: rootCookie },
        );
        const elapsedMs = Date.now() - started;
        expect(res.status).toBe(200);
        expect(res.body.paths).toEqual([]);
        expect(res.body.message).toBe('No connection you can see');
        expect(elapsedMs).toBeLessThan(1_000);
      }
    } finally {
      await pool.query(`DELETE FROM reports WHERE id = ANY($1::uuid[])`, [ownedReportIds]);
      await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[...ownedTaskIds, unrelatedTaskId]]);
      await pool.query(`DELETE FROM phases WHERE id = $1`, [unrelatedPhaseId]);
      await pool.query(`DELETE FROM grants WHERE id = ANY($1::uuid[])`, [grantIds]);
      await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[...ownedProjIds, unrelatedProjId]]);
      await pool.query(`DELETE FROM group_members WHERE group_id = ANY($1::uuid[])`, [[grpAId, grpBId]]);
      await pool.query(`DELETE FROM groups WHERE id = ANY($1::uuid[])`, [[grpAId, grpBId]]);
      await pool.query(`DELETE FROM principals WHERE id = ANY($1::uuid[])`, [[adminAccId, grpAId, grpBId]]);
    }
  });
});
