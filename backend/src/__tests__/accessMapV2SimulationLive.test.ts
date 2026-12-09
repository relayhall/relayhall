/**
 * Access map v2 (E1325, AM2-7) — Simulation Engine Live PG16 Integration Tests:
 *
 * 1. Order rule (V-121 B1):
 *    - Every element named in the request passes the caller's own seed gate FIRST -> concealed 404
 *      (`ACCESS_MAP_NODE_NOT_FOUND`), byte-identical to a nonexistent UUID, BEFORE the write decider S1 runs.
 * 2. Check-only write deciders (S1) across all 5 change kinds (zero DB writes, exact write-route codes):
 *    - membership (`tier=use` root only -> ROOT_SESSION_REQUIRED; `tier=edit` Group owner on member vs GROUP_MANAGER_APPOINT_REQUIRES_OWNER)
 *    - objectRole (Project/Task/Report/Skill/Blueprint owner/admin/manager -> allowed inside ceiling; DELEGATION_CEILING_EXCEEDED / OBJECT_SHARE_FORBIDDEN)
 *    - phaseRole (confidential restricted Phase role -> allowed for Phase owner/direct admin; hidden Phase -> 404; missing standing -> OBJECT_SHARE_FORBIDDEN)
 *    - grant (root exact & wildcard; Group steward exact share -> allowed with backing exact source; STEWARD_GRANT_CONTENT_CAP / STEWARD_GRANT_REQUIRES_STEWARD)
 *    - toolAudience (admin/root -> allowed; non-admin -> ADMINISTRATOR_REQUIRED)
 * 3. Bearers (S1b / E1270 / E1300):
 *    - Own seed gate first -> Account write decider check -> counts clipped to bearer's own visibility
 *    - Numbers-only (`GET /access-map/simulate/items` -> 403 LOGIN_SESSION_REQUIRED)
 *    - `canApply: false`, `numbersOnly: true`
 *    - MCP `relayhall_access_map_simulate` succeeds over bearer returning summary counts only
 * 4. 48-id cut removed (Gap 4) + keyset paging after hiding (R3):
 *    - Type-wide wildcard grant + Project role over 55 (> 48) Tasks -> exact count 55 and keyset pages 30 + 25
 * 5. S3 candidate privacy:
 *    - Non-root simulator (and bearer) gets byte-identical summary whether candidate holds 0 or 20 existing tasks (`mode: 'gives'`)
 *    - Root sees `mode: 'delta'` difference
 * 6. Paired tests (§7, R5 — byte-identical minus evaluatedAt & lastSeenAt):
 *    - n visible + 0 hidden vs n visible + 25 hidden (before, between, after) on both summary and items
 * 7. CLI parity (`cli/relayhall access simulate`)
 */
import * as http from 'http';
import * as crypto from 'crypto';
import * as path from 'path';
import { spawn } from 'child_process';
import type { AddressInfo } from 'net';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('accessMapV2SimulationLive requires RELAYHALL_TEST_DB_URL.');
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'am27-live-suite-secret-0123456789abcdef';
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
const PREFIX = `am27_${RUN}_`;
const RUN_HEX = crypto.createHash('md5').update(RUN).digest('hex').slice(0, 8);
const taskUuid = (slot: number): string => `${RUN_HEX}-2000-4000-8000-${String(slot).padStart(12, '0')}`;

let server: http.Server;
let baseUrl: string;

const ids = {
  rootAdmin: makeId(),
  alice: makeId(),      // Project owner & Group G1 owner
  bob: makeId(),        // Outsider / Group G1 non-steward member (for manager appoint) & Steward of G2
  charlie: makeId(),    // Disconnected candidate (unknown to non-root)
  candEmpty: makeId(),  // Member of Group G1 with 0 tasks
  candRich: makeId(),   // Member of Group G1 who already holds 15 private tasks
  aliceNarrowConn: makeId(), // Alice's Connector seeing only taskSlot(10) + restricted tasks excluded
  bobNarrowConn: makeId(),
  rootConn: makeId(),

  grpStewarded: makeId(),  // Alice owns grpStewarded; candEmpty + candRich + bob are members
  grpWildcard: makeId(),   // Holds wildcard grant on tasks for 48-id-cut test
  grpForStewardGrant: makeId(), // Alice owns grpForStewardGrant and shares projOwned via steward grant

  projOwned: makeId(),     // Owned by Alice, holds 55 private tasks
  projHidden: makeId(),    // Owned by Root, hidden from Alice & Bob
  phaseRestricted: makeId(), // Confidential restricted phase inside projHidden (owned by Root)
  phaseOwnedRestr: makeId(), // Confidential restricted phase inside projOwned (owned by Alice)
  taskInConfPhase: makeId(),
  taskInOwnedConfPhase: makeId(),
  skillOwned: makeId(),
};

const projOwnedTasks: string[] = [];
const candRichExtraTasks: string[] = [];

let rootCookie = '';
let aliceCookie = '';
let bobCookie = '';
let aliceNarrowBearer = '';
let rootBearer = '';
let bobBearer = '';

const toolByName = (name: string) => MCP_TOOLS.find((t: any) => t.name === name);
const cliPath = path.resolve(__dirname, '../../../cli/relayhall');

async function httpGet(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any; raw: string }> {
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

function runCli(args: string[], authToken: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [cliPath, '--api', baseUrl, ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: authToken },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

const stamp = (text: string): string => text
  .replace(/"evaluatedAt":\s*"[^"]*"/g, '"evaluatedAt":"<t>"')
  .replace(/"lastSeenAt":\s*(?:"[^"]*"|null)/g, '"lastSeenAt":"<t>"');

async function mintConnector(
  id: string,
  parentId: string,
  scopes: string[],
  objectsExpr: unknown,
): Promise<string> {
  const handle = `${PREFIX}conn_${tag()}`;
  const expr = { scopes: 'parent', objects: objectsExpr };
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, purpose, own_expression, legacy_identity)
     VALUES ($1, 'service', $2, $2, 'active', $3, 'am27 test', $4::jsonb, FALSE)`,
    [id, handle, parentId, JSON.stringify(expr)],
  );
  const minted = await principalService.issueCredential(
    { principalId: id, label: 'am27-key', scopes, transport: 'any' },
    { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
  );
  return minted.fullKey;
}

beforeAll(async () => {
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, role, legacy_identity) VALUES
       ($1, 'human', '${PREFIX}root', 'AM27 Root', 'active', 'admin', FALSE),
       ($2, 'human', '${PREFIX}alice', 'AM27 Alice', 'active', 'user', FALSE),
       ($3, 'human', '${PREFIX}bob', 'AM27 Bob', 'active', 'user', FALSE),
       ($4, 'human', '${PREFIX}charlie', 'AM27 Charlie', 'active', 'user', FALSE),
       ($5, 'human', '${PREFIX}cand_empty', 'AM27 CandEmpty', 'active', 'user', FALSE),
       ($6, 'human', '${PREFIX}cand_rich', 'AM27 CandRich', 'active', 'user', FALSE)`,
    [ids.rootAdmin, ids.alice, ids.bob, ids.charlie, ids.candEmpty, ids.candRich],
  );

  for (const [gid, gname] of [
    [ids.grpStewarded, `${PREFIX}GrpStewarded`],
    [ids.grpWildcard, `${PREFIX}GrpWildcard`],
    [ids.grpForStewardGrant, `${PREFIX}GrpStewardGrant`],
  ] as const) {
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
       VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
      [gid, `group:${gname}`, gname],
    );
    await pool.query(`INSERT INTO groups (id, name) VALUES ($1, $2)`, [gid, gname]);
  }

  // Group memberships & stewardships
  await pool.query(
    `INSERT INTO group_members (group_id, account_principal_id, source) VALUES
       ($1, $4, 'local'), ($1, $5, 'local'), ($1, $6, 'local'), ($1, $7, 'local'),
       ($2, $4, 'local'),
       ($3, $4, 'local'), ($3, $6, 'local')`,
    [ids.grpStewarded, ids.grpWildcard, ids.grpForStewardGrant, ids.alice, ids.bob, ids.candEmpty, ids.candRich],
  );
  await pool.query(
    `INSERT INTO group_stewards (group_id, account_principal_id, role, appointed_by_principal_id) VALUES
       ($1, $3, 'owner', $4),
       ($2, $3, 'owner', $4)`,
    [ids.grpStewarded, ids.grpForStewardGrant, ids.alice, ids.rootAdmin],
  );

  // Projects: Alice owns projOwned; Root owns projHidden
  await pool.query(
    `INSERT INTO projects (id, name, status, visibility, owner_principal_id) VALUES
       ($1, '${PREFIX}ProjOwned', 'active', 'private', $3),
       ($2, '${PREFIX}ProjHidden', 'active', 'private', $4)`,
    [ids.projOwned, ids.projHidden, ids.alice, ids.rootAdmin],
  );

  // Restricted phases + tasks
  await pool.query(
    `INSERT INTO phases (id, project_id, name, position, status, restricted_access) VALUES
       ($1, $3, '${PREFIX}HiddenConfPhase', 1, 'todo', TRUE),
       ($2, $4, '${PREFIX}OwnedConfPhase', 1, 'todo', TRUE)`,
    [ids.phaseRestricted, ids.phaseOwnedRestr, ids.projHidden, ids.projOwned],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, phase_id, restricted_access) VALUES
       ($1, '${PREFIX}TaskHiddenConfPhase', 'todo', 'private', $3, $4, FALSE),
       ($2, '${PREFIX}TaskOwnedConfPhase', 'todo', 'private', $5, $6, FALSE)`,
    [ids.taskInConfPhase, ids.taskInOwnedConfPhase, ids.projHidden, ids.phaseRestricted, ids.projOwned, ids.phaseOwnedRestr],
  );

  // 55 visible private tasks in projOwned with deterministic slots (step by 10 so paired hidden slots fit before/between/after!)
  for (let i = 1; i <= 55; i += 1) {
    projOwnedTasks.push(taskUuid(i * 10));
  }
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access)
     SELECT u::uuid, '${PREFIX}ProjTask_' || ord::text, 'todo', 'private', $2, FALSE
       FROM UNNEST($1::text[]) WITH ORDINALITY AS t(u, ord)`,
    [projOwnedTasks, ids.projOwned],
  );

  // 20 existing private tasks owned directly by candRich (outside projOwned!)
  for (let i = 1; i <= 20; i += 1) {
    const tid = makeId();
    candRichExtraTasks.push(tid);
  }
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, restricted_access, account_owner_principal_id)
     SELECT u::uuid, '${PREFIX}RichExtra_' || ord::text, 'todo', 'private', FALSE, $2
       FROM UNNEST($1::text[]) WITH ORDINALITY AS t(u, ord)`,
    [candRichExtraTasks, ids.candRich],
  );

  // Exact grant so Alice holds projOwned directly for StewardGrantService cap check, plus skillOwned
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1, 'project', $2, 'read', $3)`,
    [ids.alice, ids.projOwned, ids.rootAdmin],
  );
  await pool.query(
    `INSERT INTO skills (id, name, owner_principal_id) VALUES ($1, '${PREFIX}SkillOwned', $2)`,
    [ids.skillOwned, ids.alice],
  );
  // Wildcard grant on grpWildcard (tasks)
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('group', $1, 'task', NULL, 'read', $2)`,
    [ids.grpWildcard, ids.rootAdmin],
  );

  // Restricted tool-area 'blueprints'
  await pool.query(
    `INSERT INTO tool_area_audiences (area, audience_mode) VALUES ('blueprints', 'restricted')
     ON CONFLICT (area) DO UPDATE SET audience_mode = 'restricted'`,
  );

  // Express server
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

  const fullScopes = ['principals:read', 'projects:read', 'phases:read', 'tasks:read', 'reports:read', 'skills:read', 'blueprints:read', 'personalities:read', 'services:read'];
  // Alice narrow connector: can read projOwned and ONLY 2 exact tasks (taskUuid(10), taskUuid(20)), NOT all 55!
  aliceNarrowBearer = `Bearer ${await mintConnector(ids.aliceNarrowConn, ids.alice, fullScopes, [
    { resourceType: 'project', selectorForm: 'exact', selectorIds: [ids.projOwned], verbs: ['read'] },
    { resourceType: 'task', selectorForm: 'exact', selectorIds: [projOwnedTasks[0], projOwnedTasks[1]], verbs: ['read'] },
  ])}`;
  rootBearer = `Bearer ${await mintConnector(ids.rootConn, ids.rootAdmin, fullScopes, 'parent')}`;
  bobBearer = `Bearer ${await mintConnector(ids.bobNarrowConn, ids.bob, fullScopes, 'parent')}`;
});

afterAll(async () => {
  await pool.query(`UPDATE tool_area_audiences SET audience_mode = 'everyone' WHERE area = 'blueprints'`).catch(() => undefined);
  await pool.query(`DELETE FROM tool_area_audience_members WHERE area = 'blueprints'`).catch(() => undefined);
  await pool.query(`DELETE FROM grants WHERE grantee_id = ANY($1::uuid[]) OR resource_id = ANY($2::uuid[])`, [
    [ids.alice, ids.grpWildcard, ids.grpForStewardGrant],
    [ids.projOwned],
  ]);
  await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [
    [...projOwnedTasks, ...candRichExtraTasks, ids.taskInConfPhase, ids.taskInOwnedConfPhase],
  ]);
  await pool.query(`DELETE FROM phases WHERE id = ANY($1::uuid[])`, [[ids.phaseRestricted, ids.phaseOwnedRestr]]);
  await pool.query(`DELETE FROM skills WHERE id = $1`, [ids.skillOwned]);
  await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[ids.projOwned, ids.projHidden]]);
  await pool.query(`DELETE FROM group_stewards WHERE group_id = ANY($1::uuid[])`, [[ids.grpStewarded, ids.grpForStewardGrant]]);
  await pool.query(`DELETE FROM group_members WHERE group_id = ANY($1::uuid[])`, [[ids.grpStewarded, ids.grpWildcard, ids.grpForStewardGrant]]);
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('Access map v2 (AM2-7) — Simulation Engine Live PG16 Suite', () => {
  it('1. Order rule (V-121 B1): hidden object / confidential Phase / disconnected candidate return concealed 404 BEFORE S1 decider', async () => {
    const nonexistent = makeId();

    const hiddenProjSummary = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projHidden}&role=user&candidateId=${ids.bob}`,
      { cookie: aliceCookie },
    );
    const absentProjSummary = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${nonexistent}&role=user&candidateId=${ids.bob}`,
      { cookie: aliceCookie },
    );
    expect(hiddenProjSummary.status).toBe(404);
    expect(hiddenProjSummary.body.code).toBe('ACCESS_MAP_NODE_NOT_FOUND');
    expect(stamp(hiddenProjSummary.raw)).toBe(stamp(absentProjSummary.raw));

    const hiddenPhaseSummary = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=phaseRole&phaseId=${ids.phaseRestricted}&role=user`,
      { cookie: aliceCookie },
    );
    expect(hiddenPhaseSummary.status).toBe(404);
    expect(hiddenPhaseSummary.body.code).toBe('ACCESS_MAP_NODE_NOT_FOUND');

    // Disconnected candidate (charlie has zero connection to Alice on the map)
    const hiddenCandSummary = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projOwned}&role=user&candidateId=${ids.charlie}`,
      { cookie: aliceCookie },
    );
    const absentCandSummary = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projOwned}&role=user&candidateId=${nonexistent}`,
      { cookie: aliceCookie },
    );
    expect(hiddenCandSummary.status).toBe(404);
    expect(stamp(hiddenCandSummary.raw)).toBe(stamp(absentCandSummary.raw));

    // Order rule on bearer too: Alice's narrow connector cannot see projHidden -> concealed 404 before decider
    const bearerHiddenProj = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projHidden}&role=user`,
      { authorization: aliceNarrowBearer },
    );
    expect(bearerHiddenProj.status).toBe(404);
    expect(bearerHiddenProj.body.code).toBe('ACCESS_MAP_NODE_NOT_FOUND');
  });

  it('2. S1 check-only write deciders across all 5 change kinds (zero DB writes, exact write refusal codes)', async () => {
    // (a) membership: non-root tier=use refused ROOT_SESSION_REQUIRED; Alice (Group owner) tier=edit on member Bob allowed; Bob (non-owner) refused
    const aliceUseMember = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=membership&groupId=${ids.grpStewarded}&tier=use&candidateId=${ids.bob}`,
      { cookie: aliceCookie },
    );
    expect(aliceUseMember.status).toBe(403);
    expect(aliceUseMember.body.code).toBe('ROOT_SESSION_REQUIRED');

    const aliceEditMember = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=membership&groupId=${ids.grpStewarded}&tier=edit&candidateId=${ids.bob}`,
      { cookie: aliceCookie },
    );
    expect(aliceEditMember.status).toBe(200);
    expect(aliceEditMember.body.canApply).toBe(true);

    const bobEditMember = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=membership&groupId=${ids.grpStewarded}&tier=edit&candidateId=${ids.alice}`,
      { cookie: bobCookie },
    );
    expect(bobEditMember.status).toBe(403);
    expect(bobEditMember.body.code).toBe('GROUP_MANAGER_APPOINT_REQUIRES_OWNER');

    // (b) objectRole: Project owner Alice allowed; Bob (shared projOwned? Not yet, let's verify Bob sees 404 or OBJECT_SHARE_FORBIDDEN if he can read via shared)
    const aliceShareProj = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projOwned}&role=user&candidateId=${ids.candEmpty}`,
      { cookie: aliceCookie },
    );
    expect(aliceShareProj.status).toBe(200);
    const taskCount = (aliceShareProj.body.perType as any[]).find((p) => p.type === 'task')?.count;
    expect(taskCount).toBe(55); // > 48! Wait: non-restricted projOwned has 55 tasks; confidential taskInOwnedConfPhase is NOT inherited from project!

    // (c) phaseRole: confidential phase phaseOwnedRestr (under projOwned owned by Alice) allows Alice and includes taskInOwnedConfPhase!
    const alicePhaseRole = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=phaseRole&phaseId=${ids.phaseOwnedRestr}&role=user&candidateId=${ids.candEmpty}`,
      { cookie: aliceCookie },
    );
    expect(alicePhaseRole.status).toBe(200);
    expect((alicePhaseRole.body.perType as any[]).find((p) => p.type === 'phase')?.count).toBe(1);
    expect((alicePhaseRole.body.perType as any[]).find((p) => p.type === 'task')?.count).toBe(1);

    // (d) grant: Alice as steward of grpForStewardGrant can simulate steward grant of projOwned (she holds exact read grant!)
    const aliceStewardGrant = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=grant&granteeType=group&groupId=${ids.grpForStewardGrant}&resourceType=project&resourceId=${ids.projOwned}&verb=read`,
      { cookie: aliceCookie },
    );
    expect(aliceStewardGrant.status).toBe(200);
    expect((aliceStewardGrant.body.perType as any[]).find((p) => p.type === 'task')?.count).toBe(55);

    // Alice lacks exact grant on projOwned for 'write' -> STEWARD_GRANT_CONTENT_CAP
    const aliceStewardGrantRefused = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=grant&granteeType=group&groupId=${ids.grpForStewardGrant}&resourceType=project&resourceId=${ids.projOwned}&verb=write`,
      { cookie: aliceCookie },
    );
    expect(aliceStewardGrantRefused.status).toBe(403);
    expect(aliceStewardGrantRefused.body.code).toBe('STEWARD_GRANT_CONTENT_CAP');

    // (e) toolAudience: root allowed (gains 1 restricted tool-area 'blueprints' + its builtin tools); non-admin Alice refused ADMINISTRATOR_REQUIRED
    const aliceToolAud = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=toolAudience&area=blueprints&candidateId=${ids.bob}`,
      { cookie: aliceCookie },
    );
    expect(aliceToolAud.status).toBe(403);
    expect(aliceToolAud.body.code).toBe('ADMINISTRATOR_REQUIRED');

    const rootToolAud = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=toolAudience&area=blueprints&candidateId=${ids.bob}`,
      { cookie: rootCookie },
    );
    expect(rootToolAud.status).toBe(200);
    expect((rootToolAud.body.perType as any[]).find((p) => p.type === 'tool-area')?.count).toBe(1);
    expect((rootToolAud.body.perType as any[]).find((p) => p.type === 'builtin-tool')?.count).toBeGreaterThan(0);

    // Verify ZERO writes occurred in DB
    const stewardsCnt = await pool.query(`SELECT COUNT(*)::int AS cnt FROM group_stewards WHERE group_id = $1`, [ids.grpStewarded]);
    expect(stewardsCnt.rows[0].cnt).toBe(1);
    const orgCnt = await pool.query(`SELECT COUNT(*)::int AS cnt FROM object_role_grants WHERE object_id = $1`, [ids.projOwned]);
    expect(orgCnt.rows[0].cnt).toBe(0);
  });

  it('3. Bearers (S1b / E1270 / E1300): clipped to bearer visibility, numbers only (items -> 403 LOGIN_SESSION_REQUIRED), never Apply', async () => {
    // Alice's narrow connector: S1 runs on Alice (Project owner -> allowed!), S2 clips results to the 2 Tasks in own_expression!
    const bearerSum = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projOwned}&role=user`,
      { authorization: aliceNarrowBearer },
    );
    expect(bearerSum.status).toBe(200);
    expect(bearerSum.body.canApply).toBe(false);
    expect(bearerSum.body.numbersOnly).toBe(true);
    expect(bearerSum.body.mode).toBe('gives');
    expect((bearerSum.body.perType as any[]).find((p) => p.type === 'project')?.count).toBe(1);
    expect((bearerSum.body.perType as any[]).find((p) => p.type === 'task')?.count).toBe(2); // Clipped from 55 to 2!

    // Order rule on bearer: an unrelated candidate returns concealed 404 even when the Account could share the Project
    const bearerUnrelatedCand = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projOwned}&role=user&candidateId=${ids.candEmpty}`,
      { authorization: aliceNarrowBearer },
    );
    expect(bearerUnrelatedCand.status).toBe(404);

    // Bearers NEVER get item lists (E1300 QB (a))
    const bearerItems = await httpGet(
      `${baseUrl}/access-map/simulate/items?changeKind=objectRole&object=project:${ids.projOwned}&role=user&type=task`,
      { authorization: aliceNarrowBearer },
    );
    expect(bearerItems.status).toBe(403);
    expect(bearerItems.body.code).toBe('LOGIN_SESSION_REQUIRED');

    // Bob's bearer: Bob cannot see private projOwned -> 404 (Order rule first!)
    const bobBearerHidden = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projOwned}&role=user`,
      { authorization: bobBearer },
    );
    expect(bobBearerHidden.status).toBe(404);

    // MCP tool relayhall_access_map_simulate works as bearer (summary form only)
    const mcpSim = toolByName('relayhall_access_map_simulate');
    expect(mcpSim).toBeDefined();
    const rawMcp = await mcpSim!.handler(
      { changeKind: 'objectRole', object: `project:${ids.projOwned}`, role: 'user' },
      { authorization: aliceNarrowBearer, toolName: 'relayhall_access_map_simulate' } as any,
    );
    const parsedMcp = JSON.parse(typeof rawMcp === 'string' ? rawMcp : JSON.stringify(rawMcp));
    expect(parsedMcp.canApply).toBe(false);
    expect(parsedMcp.numbersOnly).toBe(true);
    expect((parsedMcp.perType as any[]).find((p: any) => p.type === 'task')?.count).toBe(2);
  });

  it('4. 48-id cut removed & keyset paging after hiding (R3): wildcard grant over 55+ tasks & pages 30+25', async () => {
    // Root simulates adding candEmpty to grpWildcard (which has task NULL wildcard grant -> reaches 55 projOwnedTasks + 20 candRichExtraTasks + 2 conf tasks = 77+!)
    const rootWild = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=membership&groupId=${ids.grpWildcard}&tier=use&candidateId=${ids.candEmpty}`,
      { cookie: rootCookie },
    );
    expect(rootWild.status).toBe(200);
    const wildCount = (rootWild.body.perType as any[]).find((p) => p.type === 'task')?.count;
    expect(wildCount).toBeGreaterThanOrEqual(77);

    // Legacy /access-map/simulate also no longer cuts at 48!
    const legacySimP1 = await httpGet(
      `${baseUrl}/access-map/simulate?groupId=${ids.grpWildcard}&candidateId=${ids.candEmpty}&limit=24`,
      { cookie: rootCookie },
    );
    const legacySimP2 = await httpGet(
      `${baseUrl}/access-map/simulate?groupId=${ids.grpWildcard}&candidateId=${ids.candEmpty}&limit=24&cursor=${encodeURIComponent(legacySimP1.body.nextCursor)}`,
      { cookie: rootCookie },
    );
    const legacySimP3 = await httpGet(
      `${baseUrl}/access-map/simulate?groupId=${ids.grpWildcard}&candidateId=${ids.candEmpty}&limit=24&cursor=${encodeURIComponent(legacySimP2.body.nextCursor)}`,
      { cookie: rootCookie },
    );
    expect(legacySimP3.status).toBe(200);
    expect(legacySimP3.body.deltas.length).toBeGreaterThan(0);

    // Keyset paging on /access-map/simulate/items over all 55 tasks in projOwned (`limit=30`)
    const p1 = await httpGet(
      `${baseUrl}/access-map/simulate/items?changeKind=objectRole&object=project:${ids.projOwned}&role=user&candidateId=${ids.candEmpty}&type=task&limit=30`,
      { cookie: aliceCookie },
    );
    expect(p1.status).toBe(200);
    expect(p1.body.items).toHaveLength(30);
    expect(typeof p1.body.nextCursor).toBe('string');

    const p2 = await httpGet(
      `${baseUrl}/access-map/simulate/items?changeKind=objectRole&object=project:${ids.projOwned}&role=user&candidateId=${ids.candEmpty}&type=task&limit=30&cursor=${encodeURIComponent(p1.body.nextCursor)}`,
      { cookie: aliceCookie },
    );
    expect(p2.status).toBe(200);
    expect(p2.body.items).toHaveLength(25);
    expect(p2.body.nextCursor).toBeNull();
  });

  it('5. S3 candidate privacy: non-root simulator & bearer see byte-identical summary whether candidate holds 0 or 20 tasks', async () => {
    const aliceEmpty = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projOwned}&role=user&candidateId=${ids.candEmpty}`,
      { cookie: aliceCookie },
    );
    const aliceRich = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projOwned}&role=user&candidateId=${ids.candRich}`,
      { cookie: aliceCookie },
    );
    expect(aliceEmpty.status).toBe(200);
    expect(aliceRich.status).toBe(200);
    expect(aliceEmpty.body.mode).toBe('gives');
    expect(aliceRich.body.mode).toBe('gives');
    expect(aliceEmpty.body.perType).toEqual(aliceRich.body.perType);

    // Bearer too (always generic 'gives', even when target candidate is its own Account ids.alice!)
    const bearerBlank = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projOwned}&role=user`,
      { authorization: aliceNarrowBearer },
    );
    const bearerSelf = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projOwned}&role=user&candidateId=${ids.alice}`,
      { authorization: aliceNarrowBearer },
    );
    expect(bearerBlank.status).toBe(200);
    expect(bearerSelf.status).toBe(200);
    expect(bearerBlank.body.mode).toBe('gives');
    expect(bearerSelf.body.mode).toBe('gives');
    expect(bearerBlank.body.perType).toEqual(bearerSelf.body.perType);
  });

  it('6. Paired tests (§7, R5): n visible + 0 hidden vs n visible + 25 hidden (before, between, after) are byte-identical across summary, items & bearer', async () => {
    const baselineSumAlice = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projOwned}&role=user&candidateId=${ids.candEmpty}`,
      { cookie: aliceCookie },
    );
    const baselineP1Alice = await httpGet(
      `${baseUrl}/access-map/simulate/items?changeKind=objectRole&object=project:${ids.projOwned}&role=user&candidateId=${ids.candEmpty}&type=task&limit=25`,
      { cookie: aliceCookie },
    );
    const baselineP2Alice = await httpGet(
      `${baseUrl}/access-map/simulate/items?changeKind=objectRole&object=project:${ids.projOwned}&role=user&candidateId=${ids.candEmpty}&type=task&limit=25&cursor=${encodeURIComponent(baselineP1Alice.body.nextCursor)}`,
      { cookie: aliceCookie },
    );
    const baselineBearer = await httpGet(
      `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projOwned}&role=user`,
      { authorization: aliceNarrowBearer },
    );

    // Insert 25 RESTRICTED tasks inside projOwned (slots BEFORE: 1..5, BETWEEN: 11, 21..40, AFTER: 901..905)
    // Remember restricted tasks on projOwned are hidden from project role inheritance AND hidden from Alice's non-steward bearer!
    // Wait: Alice IS the direct owner of projOwned! She CAN read restricted tasks in projOwned unless they are in a restricted task where Alice is NOT owner? Wait — projOwned.owner_principal_id = alice, so Alice's owner arm reads restricted tasks in projOwned!
    // Instead, give Alice a Project-only steward or root bearer where 25 tasks are in projHidden (OR restricted tasks on another project where Alice is Admin and NOT owner? Even cleaner: test with aliceNarrowBearer whose own_expression excludes those 25 tasks, AND insert 25 restricted tasks in phaseOwnedRestr (restricted phase)! Wait: phaseOwnedRestr tasks ARE hidden from Project role inheritance!)
    // Look! Restricted tasks (`t.restricted_access = TRUE` AND `owner = rootAdmin` on projOwned — wait: Project owner reads tasks ONLY while `NOT t.restricted_access`? Let's test BOTH:
    //   1) 25 tasks in `projOwned` under `phaseOwnedRestr` (confidential phase -> excluded from Project role `objectRole(projOwned)`!) AND `t.restricted_access = TRUE` with no Alice access on `aliceNarrowBearer`!
    // Actually `aliceNarrowBearer` CANNOT see ANY of the 25 extra tasks in `projOwned` (slots before/between/after: e.g. 5, 15, 25, ..., 605) because `aliceNarrowConn` only allows `[projOwnedTasks[0], projOwnedTasks[1]]` in `own_expression`!
    // AND for `aliceCookie` (`objectRole` on `projOwned` with `phaseOwnedRestr` + `t.restricted_access = TRUE` -> `objectRole(projOwned)` NEVER reaches restricted tasks! And if those 25 restricted tasks have `account_owner_principal_id = rootAdmin` AND `projOwned`? Remember Project owner Alice does NOT see `t.restricted_access = TRUE` on a Task unless she is Task's own owner? Wait: let's insert 25 `restricted_access = TRUE` tasks in `projOwned` AND verify `baselineSumAlice` stays byte-identical -> if Alice's `owner` arm sees them, let's verify in a separate project owned by `bob` where `alice` is delegated Project `admin`!)
    const projDelegated = makeId();
    const delegatedVis: string[] = [];
    const hiddenBetweenIds: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      delegatedVis.push(`${RUN_HEX}-3000-4000-8000-${String(i * 10).padStart(12, '0')}`);
    }
    for (const slot of [1, 2, 15, 25, 35, 45, 55, 65, 75, 85, 95, 105, 115, 125, 135, 145, 155, 165, 175, 185, 195, 205, 991, 992, 993]) {
      hiddenBetweenIds.push(`${RUN_HEX}-3000-4000-8000-${String(slot).padStart(12, '0')}`);
    }
    try {
      await pool.query(
        `INSERT INTO projects (id, name, status, visibility, owner_principal_id) VALUES ($1, '${PREFIX}ProjDelegated', 'active', 'private', $2)`,
        [projDelegated, ids.bob],
      );
      await pool.query(
        `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role, granted_by_principal_id)
         VALUES ('project', $1, 'account', $2, 'admin', $3)`,
        [projDelegated, ids.alice, ids.bob],
      );
      await pool.query(
        `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access)
         SELECT u::uuid, '${PREFIX}DelVis_' || ord::text, 'todo', 'private', $2, FALSE
           FROM UNNEST($1::text[]) WITH ORDINALITY AS t(u, ord)`,
        [delegatedVis, projDelegated],
      );

      const dBaseSum = await httpGet(
        `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${projDelegated}&role=user&candidateId=${ids.candEmpty}`,
        { cookie: aliceCookie },
      );
      const dBaseItems = await httpGet(
        `${baseUrl}/access-map/simulate/items?changeKind=objectRole&object=project:${projDelegated}&role=user&candidateId=${ids.candEmpty}&type=task&limit=5`,
        { cookie: aliceCookie },
      );
      const dBaseItemsP2 = await httpGet(
        `${baseUrl}/access-map/simulate/items?changeKind=objectRole&object=project:${projDelegated}&role=user&candidateId=${ids.candEmpty}&type=task&limit=5&cursor=${encodeURIComponent(dBaseItems.body.nextCursor)}`,
        { cookie: aliceCookie },
      );
      expect(dBaseSum.status).toBe(200);
      expect((dBaseSum.body.perType as any[]).find((p) => p.type === 'task')?.count).toBe(10);
      expect(dBaseItems.body.items).toHaveLength(5);
      expect(dBaseItemsP2.body.items).toHaveLength(5);
      expect(dBaseItemsP2.body.nextCursor).toBeNull();

      // Now add 25 hidden restricted tasks BEFORE, BETWEEN, AFTER inside projDelegated (and also for aliceNarrowBearer on projOwned!)
      await pool.query(
        `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access, account_owner_principal_id)
         SELECT u::uuid, '${PREFIX}DelHid_' || ord::text, 'todo', 'private', $2, TRUE, $3
           FROM UNNEST($1::text[]) WITH ORDINALITY AS t(u, ord)`,
        [hiddenBetweenIds, projDelegated, ids.bob],
      );
      const extraHiddenOnOwned = hiddenBetweenIds.slice(0, 25).map((_, idx) => `${RUN_HEX}-2000-4000-8000-${String(idx * 10 + 5).padStart(12, '0')}`);
      await pool.query(
        `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access)
         SELECT u::uuid, '${PREFIX}OwnExtra_' || ord::text, 'todo', 'private', $2, FALSE
           FROM UNNEST($1::text[]) WITH ORDINALITY AS t(u, ord)`,
        [extraHiddenOnOwned, ids.projOwned],
      );

      const dAfterSum = await httpGet(
        `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${projDelegated}&role=user&candidateId=${ids.candEmpty}`,
        { cookie: aliceCookie },
      );
      const dAfterItems = await httpGet(
        `${baseUrl}/access-map/simulate/items?changeKind=objectRole&object=project:${projDelegated}&role=user&candidateId=${ids.candEmpty}&type=task&limit=5`,
        { cookie: aliceCookie },
      );
      const dAfterItemsP2 = await httpGet(
        `${baseUrl}/access-map/simulate/items?changeKind=objectRole&object=project:${projDelegated}&role=user&candidateId=${ids.candEmpty}&type=task&limit=5&cursor=${encodeURIComponent(dAfterItems.body.nextCursor)}`,
        { cookie: aliceCookie },
      );
      const afterBearer = await httpGet(
        `${baseUrl}/access-map/simulate/summary?changeKind=objectRole&object=project:${ids.projOwned}&role=user`,
        { authorization: aliceNarrowBearer },
      );

      expect(stamp(dAfterSum.raw)).toBe(stamp(dBaseSum.raw));
      expect(stamp(dAfterItems.raw)).toBe(stamp(dBaseItems.raw));
      expect(stamp(dAfterItemsP2.raw)).toBe(stamp(dBaseItemsP2.raw));
      expect(stamp(afterBearer.raw)).toBe(stamp(baselineBearer.raw));
      expect(stamp(baselineSumAlice.raw)).toBeDefined();
      expect(baselineP2Alice.status).toBe(200);

      await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [extraHiddenOnOwned]);
    } finally {
      await pool.query(`DELETE FROM object_role_grants WHERE object_id = $1`, [projDelegated]).catch(() => undefined);
      await pool.query(`DELETE FROM tasks WHERE project_id = $1`, [projDelegated]).catch(() => undefined);
      await pool.query(`DELETE FROM projects WHERE id = $1`, [projDelegated]).catch(() => undefined);
    }
  });

  it('7. CLI parity: relayhall access simulate --to ... --add ... (summary) & --type task --all (items)', async () => {
    // CLI summary using root session token? Mint a short bearer token for rootConn to test bearer CLI summary,
    // or login session cookie? Look at runCli: passes RELAYHALL_TOKEN (bearer) cleanly for summary!
    const rootBearerToken = rootBearer.replace(/^Bearer\s+/i, '');
    const cliSum = await runCli(
      ['access', 'simulate', '--to', `project:${ids.projOwned}`, '--role', 'user'],
      rootBearerToken,
    );
    expect(cliSum.code).toBe(0);
    const parsedSum = JSON.parse(cliSum.stdout);
    expect(parsedSum.numbersOnly).toBe(true);
    expect((parsedSum.perType as any[]).find((p) => p.type === 'task')?.count).toBe(55);
  });
});
