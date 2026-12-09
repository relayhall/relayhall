/**
 * AM2-1b — Three visibility changes (E1264, E1271, E1272) Live PG16 Verification.
 *
 * Proves against live PostgreSQL + production auth/authz routers:
 *   1. E1264 Connected people only: self/chain, Group co-members/stewards, Task/Project/Report
 *      readable-object principals (verifying Report author-erasure & promotion rules; hidden filter
 *      always wins; parent Account only when itself connected); uniform 404 body for unconnected;
 *      GET /principals not narrowed; R5 paired tests + production-sized cost check.
 *   2. E1271 Member sees own Groups' grants/roles/profiles towards readable objects (plus type-wide
 *      when page read scope held); bearers unchanged; why <= map; R5 paired tests.
 *   3. E1272 Restricted tool-area audience edge visible to members/stewards/editors/root login
 *      sessions ONLY; bearers & outsiders omitted; why <= map; R5 paired tests.
 */
import * as crypto from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('accessMapV2VisibilityLive requires RELAYHALL_TEST_DB_URL.');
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'am21b-live-suite-secret-0123456789abcdef';
process.env.RELAYHALL_SESSIONS = 'on';

const express = require('express');
const { pool } = require('../db/connection');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const accessMapRoutes = require('../routes/accessMap').default;
const principalsRoutes = require('../routes/principals').default;
const { apiErrorHandler } = require('../utils/apiErrors');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');

jest.setTimeout(180_000);

const makeId = (): string => crypto.randomUUID();
const tag = (): string => crypto.randomBytes(4).toString('hex');
const RUN = tag();
const PREFIX = `am21b_${RUN}_`;

let server: http.Server;
let baseUrl = '';

const ids = {
  rootAdmin: makeId(),
  alice: makeId(),
  aliceConn: makeId(),
  aliceAgent: makeId(),
  coMember: makeId(),
  outsider: makeId(),
  taskAssignPerson: makeId(),
  taskShepPerson: makeId(),
  taskVerifPerson: makeId(),
  taskAcctOwnerPerson: makeId(),
  projOwnerPerson: makeId(),
  repAuthorPerson: makeId(),
  erasedAuthorPerson: makeId(),
  hiddenPerson: makeId(),
  strangerParent: makeId(),
  strangerAgent: makeId(),
  memberOnly: makeId(),

  gShared: makeId(),
  gMemberAuth: makeId(),
  gToolAreaMember: makeId(),
  gToolAreaHidden: makeId(),

  projReadable: makeId(),
  projOwnerConn: makeId(),
  projHidden: makeId(),

  taskReadable: makeId(),
  taskHidden: makeId(),
  taskHiddenAssign: makeId(),
  taskAgentVerif: makeId(),
  taskGroupGrant: makeId(),
  taskGroupRole: makeId(),
  taskGroupProf: makeId(),
  taskHiddenGroupGrant: makeId(),
  taskHiddenGroupRole: makeId(),
  taskHiddenGroupProf: makeId(),

  repReadable: makeId(),
  repErasedAuthor: makeId(),
  repHidden: makeId(),

  grantWildcardTask: makeId(),
  grantWildcardBlueprint: makeId(),
  profVisible: makeId(),
  profVisibleVer: makeId(),
  profHiddenOnly: makeId(),
  profHiddenOnlyVer: makeId(),
};

let rootCookie = '';
let aliceCookie = '';
let memberOnlyCookie = '';
let memberBearer = '';
let memConnId = '';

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
  return JSON.stringify(obj);
}

async function mintHuman(id: string, handle: string, role: string, isHidden = false): Promise<void> {
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, role, metadata, legacy_identity)
     VALUES ($1, 'human', $2, $2, 'active', $3, $4::jsonb, FALSE)`,
    [id, handle, role, JSON.stringify(isHidden ? { internal: true } : {})],
  );
}

async function mintChild(
  id: string,
  kind: 'service' | 'agent',
  handle: string,
  parentId: string,
  scopes: string[],
  issueKey = false,
  boundTaskId: string | null = null,
): Promise<string> {
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, bound_task_id, bound_task_role, purpose, own_expression, legacy_identity)
     VALUES ($1, $2, $3, $3, 'active', $4, $5, $6, 'am21b test', $7::jsonb, FALSE)`,
    [id, kind, handle, parentId, boundTaskId, kind === 'agent' ? 'implementer' : null, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  if (!issueKey) return '';
  const minted = await principalService.issueCredential(
    { principalId: id, label: `${handle}-k`, scopes, transport: 'any' },
    { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
  );
  return `Bearer ${minted.fullKey}`;
}

beforeAll(async () => {
  await mintHuman(ids.rootAdmin, `${PREFIX}root`, 'admin');
  await mintHuman(ids.alice, `${PREFIX}alice`, 'user');
  await mintHuman(ids.coMember, `${PREFIX}comem`, 'user');
  await mintHuman(ids.outsider, `${PREFIX}outsider`, 'user');
  await mintHuman(ids.taskAssignPerson, `${PREFIX}t_assign`, 'user');
  await mintHuman(ids.taskShepPerson, `${PREFIX}t_shep`, 'user');
  await mintHuman(ids.taskVerifPerson, `${PREFIX}t_verif`, 'user');
  await mintHuman(ids.taskAcctOwnerPerson, `${PREFIX}t_acct`, 'user');
  await mintHuman(ids.projOwnerPerson, `${PREFIX}p_owner`, 'user');
  await mintHuman(ids.repAuthorPerson, `${PREFIX}r_auth`, 'user');
  await mintHuman(ids.erasedAuthorPerson, `${PREFIX}r_erased`, 'user');
  await mintHuman(ids.hiddenPerson, `${PREFIX}hidden_p`, 'user', true);
  await mintHuman(ids.strangerParent, `${PREFIX}stranger_parent`, 'user');
  await mintHuman(ids.memberOnly, `${PREFIX}member_only`, 'user');

  const fullScopes = ['principals:read', 'tasks:read', 'projects:read', 'reports:read', 'services:read', 'blueprints:read'];
  await mintChild(ids.aliceConn, 'service', `${PREFIX}alice_conn`, ids.alice, fullScopes, false);

  memConnId = makeId();
  memberBearer = await mintChild(memConnId, 'service', `${PREFIX}mem_conn`, ids.memberOnly, fullScopes, true);

  // Groups
  for (const [gid, name] of [
    [ids.gShared, `${PREFIX}GShared`],
    [ids.gMemberAuth, `${PREFIX}GMAuth`],
    [ids.gToolAreaMember, `${PREFIX}GTAVis`],
    [ids.gToolAreaHidden, `${PREFIX}GTAHid`],
  ] as const) {
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
       VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
      [gid, `group:${name.toLowerCase()}`, name],
    );
    await pool.query(`INSERT INTO groups (id, name) VALUES ($1, $2)`, [gid, name]);
  }
  await pool.query(
    `INSERT INTO group_members (group_id, account_principal_id, source) VALUES
       ($1, $5, 'local'), ($1, $6, 'local'),
       ($2, $7, 'local'),
       ($3, $7, 'local'),
       ($4, $8, 'local')`,
    [ids.gShared, ids.gMemberAuth, ids.gToolAreaMember, ids.gToolAreaHidden, ids.alice, ids.coMember, ids.memberOnly, ids.outsider],
  );

  // Projects
  await pool.query(
    `INSERT INTO projects (id, name, status, visibility, owner_principal_id) VALUES
       ($1, '${PREFIX}ProjRead', 'active', 'shared', $4),
       ($2, '${PREFIX}ProjOwnConn', 'active', 'shared', $5),
       ($3, '${PREFIX}ProjHid', 'active', 'private', $4)`,
    [ids.projReadable, ids.projOwnerConn, ids.projHidden, ids.rootAdmin, ids.projOwnerPerson],
  );

  // Tasks (create core readable/hidden tasks first, then bind Agents, then create taskAgentVerif referencing strangerAgent!)
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access,
       owner_principal_id, shepherd_principal_id, verifier_principal_id, account_owner_principal_id)
     VALUES
       ($1, '${PREFIX}TaskRead', 'todo', 'shared', $4, FALSE, $6, $7, $8, $9),
       ($2, '${PREFIX}TaskHid', 'todo', 'private', $5, TRUE, $10, NULL, NULL, NULL),
       ($3, '${PREFIX}TaskHidAssign', 'todo', 'shared', $4, FALSE, $11, NULL, NULL, NULL)`,
    [
      ids.taskReadable, ids.taskHidden, ids.taskHiddenAssign,
      ids.projReadable, ids.projHidden,
      ids.taskAssignPerson, ids.taskShepPerson, ids.taskVerifPerson, ids.taskAcctOwnerPerson,
      ids.outsider, ids.hiddenPerson,
    ],
  );
  await mintChild(ids.aliceAgent, 'agent', `${PREFIX}alice_agent`, ids.aliceConn, ['principals:read', 'tasks:read'], false, ids.taskReadable);
  await mintChild(ids.strangerAgent, 'agent', `${PREFIX}stranger_agent`, ids.strangerParent, ['principals:read', 'tasks:read'], false, ids.taskReadable);
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access, verifier_principal_id)
     VALUES ($1, '${PREFIX}TaskAgentVerif', 'todo', 'shared', $2, FALSE, $3)`,
    [ids.taskAgentVerif, ids.projReadable, ids.strangerAgent],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access) VALUES
       ($1, '${PREFIX}TaskGroupGrant', 'todo', 'private', $2, TRUE)`,
    [ids.taskGroupGrant, ids.projHidden],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access) VALUES
       ($1, '${PREFIX}TaskGRole', 'todo', 'private', $6, TRUE),
       ($2, '${PREFIX}TaskGProf', 'todo', 'private', $6, TRUE),
       ($3, '${PREFIX}TaskHGG', 'todo', 'private', $6, TRUE),
       ($4, '${PREFIX}TaskHGR', 'archived', 'private', $6, TRUE),
       ($5, '${PREFIX}TaskHGP', 'todo', 'private', $6, TRUE)`,
    [ids.taskGroupRole, ids.taskGroupProf, ids.taskHiddenGroupGrant, ids.taskHiddenGroupRole, ids.taskHiddenGroupProf, ids.projHidden],
  );

  // Reports
  await pool.query(
    `INSERT INTO reports (id, title, content, status, visibility, project_id, author_principal_id, author_actor_id) VALUES
       ($1, '${PREFIX}RepRead', 'ok', 'active', 'shared', $4, $5, '${PREFIX}r_auth'),
       ($2, '${PREFIX}RepErased', 'ok', 'active', 'shared', $4, $6, NULL),
       ($3, '${PREFIX}RepHid', 'hid', 'active', 'private', $7, $8, '${PREFIX}outsider')`,
    [ids.repReadable, ids.repErasedAuthor, ids.repHidden, ids.projReadable, ids.repAuthorPerson, ids.erasedAuthorPerson, ids.projHidden, ids.outsider],
  );

  // E1271: gMemberAuth holds visible + unreadable Grants, Object Roles, and Profiles;
  // memberOnly can read taskGroupGrant/taskGroupRole/taskGroupProf (and skill/blueprint type-wide)
  // AND cannot read taskHiddenGroupGrant (use-only), repHidden (restricted-link guard), or taskHiddenGroupProf (use-only).
  await pool.query(
    `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES
       ($1, 'group', $5, 'task', $6, 'read'),
       ($2, 'group', $5, 'task', $7, 'use'),
       ($3, 'group', $5, 'skill', NULL, 'read'),
       ($4, 'group', $5, 'blueprint', NULL, 'read')`,
    [makeId(), makeId(), ids.grantWildcardTask, ids.grantWildcardBlueprint, ids.gMemberAuth, ids.taskGroupGrant, ids.taskHiddenGroupGrant],
  );
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES
       ('principal', $1, 'task', $2, 'read'),
       ('principal', $1, 'task', $3, 'read'),
       ('principal', $1, 'task', $4, 'read')`,
    [ids.memberOnly, ids.taskGroupGrant, ids.taskGroupRole, ids.taskGroupProf],
  );

  await pool.query(
    `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role, granted_by_principal_id) VALUES
       ('task', $1, 'group', $3, 'user', $4),
       ('task', $2, 'group', $3, 'user', $4)`,
    [ids.taskGroupRole, ids.taskHiddenGroupRole, ids.gMemberAuth, ids.rootAdmin],
  );

  // Profiles
  await pool.query(`INSERT INTO access_profiles (id, name, created_by_principal_id) VALUES ($1, '${PREFIX}ProfVis', $3), ($2, '${PREFIX}ProfHid', $3)`, [ids.profVisible, ids.profHiddenOnly, ids.rootAdmin]);
  await pool.query(`INSERT INTO access_profile_versions (id, profile_id, version_number, created_by_principal_id) VALUES ($1, $3, 1, $5), ($2, $4, 1, $5)`, [ids.profVisibleVer, ids.profHiddenOnlyVer, ids.profVisible, ids.profHiddenOnly, ids.rootAdmin]);
  await pool.query(
    `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs) VALUES
       ($1, 'task', 'exact', $3::uuid[], ARRAY['read']::text[]),
       ($2, 'task', 'exact', $4::uuid[], ARRAY['use']::text[])`,
    [ids.profVisibleVer, ids.profHiddenOnlyVer, [ids.taskGroupProf], [ids.taskHiddenGroupProf]],
  );
  await pool.query(`UPDATE access_profiles SET published_version_id = $1 WHERE id = $2`, [ids.profVisibleVer, ids.profVisible]);
  await pool.query(`UPDATE access_profiles SET published_version_id = $1 WHERE id = $2`, [ids.profHiddenOnlyVer, ids.profHiddenOnly]);
  await pool.query(
    `INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES
       ($1, 'group', $3),
       ($2, 'group', $3)`,
    [ids.profVisible, ids.profHiddenOnly, ids.gMemberAuth],
  );

  // E1272: restricted tool area 'knowledge' with gToolAreaMember + gToolAreaHidden
  await pool.query(
    `INSERT INTO tool_area_audiences (area, audience_mode, updated_by_principal_id)
     VALUES ('knowledge', 'restricted', $1)
     ON CONFLICT (area) DO UPDATE SET audience_mode = 'restricted', updated_by_principal_id = EXCLUDED.updated_by_principal_id`,
    [ids.rootAdmin],
  );
  await pool.query(
    `INSERT INTO tool_area_audience_members (area, subject_type, subject_id, added_by_principal_id) VALUES
       ('knowledge', 'group', $1, $3),
       ('knowledge', 'group', $2, $3)`,
    [ids.gToolAreaMember, ids.gToolAreaHidden, ids.rootAdmin],
  );

  const app = express();
  app.use(express.json());
  app.use('/access-map', authMiddleware, sharedAuthorizationMiddleware, accessMapRoutes);
  app.use('/principals', authMiddleware, sharedAuthorizationMiddleware, principalsRoutes);
  app.use(apiErrorHandler);

  server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  rootCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.rootAdmin })).token}`;
  aliceCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.alice })).token}`;
  memberOnlyCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.memberOnly })).token}`;
});

afterAll(async () => {
  await pool.query(`DELETE FROM tool_area_audience_members WHERE area = 'knowledge' AND subject_id = ANY($1::uuid[])`, [[ids.gToolAreaMember, ids.gToolAreaHidden]]);
  await pool.query(`UPDATE tool_area_audiences SET audience_mode = 'everyone' WHERE area = 'knowledge'`);
  await pool.query(`DELETE FROM access_profile_assignments WHERE profile_id = ANY($1::uuid[])`, [[ids.profVisible, ids.profHiddenOnly]]);
  await pool.query(`DELETE FROM object_role_grants WHERE subject_id = $1`, [ids.gMemberAuth]);
  await pool.query(`DELETE FROM grants WHERE grantee_id = ANY($1::uuid[])`, [[ids.gMemberAuth, ids.memberOnly]]);
  await pool.query(`DELETE FROM reports WHERE id = ANY($1::uuid[])`, [[ids.repReadable, ids.repErasedAuthor, ids.repHidden]]);
  await pool.query(`DELETE FROM tasks WHERE id = $1`, [ids.taskAgentVerif]);
  await pool.query(`DELETE FROM principals WHERE id = ANY($1::uuid[])`, [[ids.aliceAgent, ids.strangerAgent]]);
  await pool.query(`DELETE FROM tasks WHERE project_id = ANY($1::uuid[])`, [[ids.projReadable, ids.projHidden]]);
  await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[ids.projReadable, ids.projOwnerConn, ids.projHidden]]);
  await pool.query(`DELETE FROM group_members WHERE group_id = ANY($1::uuid[])`, [[ids.gShared, ids.gMemberAuth, ids.gToolAreaMember, ids.gToolAreaHidden]]);
  await pool.query(`DELETE FROM groups WHERE id = ANY($1::uuid[])`, [[ids.gShared, ids.gMemberAuth, ids.gToolAreaMember, ids.gToolAreaHidden]]);
  await pool.query(`DELETE FROM auth_sessions WHERE principal_id = ANY($1::uuid[])`, [[ids.rootAdmin, ids.alice, ids.memberOnly, ids.outsider]]);
  await pool.query(`DELETE FROM principal_credentials WHERE principal_id IN (SELECT id FROM principals WHERE handle LIKE '${PREFIX}%')`);
  await pool.query(`DELETE FROM principals WHERE id <> $1 AND (handle LIKE '${PREFIX}%' OR handle LIKE 'group:${PREFIX}%')`, [ids.rootAdmin]);
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('AM2-1b Three visibility changes Live PG16', () => {
  it('E1264 Connected people: enforces 3 arms, Report-erased/hidden-filter precedence, parent-only-if-connected, uniform 404, GET /principals unchanged', async () => {
    // 1. Root sees everyone active
    const rootOut = await httpGet(`${baseUrl}/access-map/neighbours?node=account:${ids.outsider}`, { cookie: rootCookie });
    expect(rootOut.status).toBe(200);

    // 2. Alice cannot seed unconnected outsider (404 byte-identical to missing UUID); GET /principals still lists outsider!
    const missing = await httpGet(`${baseUrl}/access-map/neighbours?node=account:${makeId()}`, { cookie: aliceCookie });
    const unconn = await httpGet(`${baseUrl}/access-map/neighbours?node=account:${ids.outsider}`, { cookie: aliceCookie });
    expect(missing.status).toBe(404);
    expect(unconn.status).toBe(404);
    expect(stamp(unconn.raw)).toBe(stamp(missing.raw));
    const unconnCats = await httpGet(`${baseUrl}/access-map/categories?node=account:${ids.outsider}`, { cookie: aliceCookie });
    expect(unconnCats.status).toBe(404);

    const prinList = await httpGet(`${baseUrl}/principals`, { cookie: aliceCookie });
    expect(prinList.status).toBe(200);
    expect((prinList.body.principals as any[]).some((p) => p.id === ids.outsider)).toBe(true);

    // 3. Arms 1, 2, 3 positive controls
    for (const [kind, id] of [
      ['account', ids.alice],
      ['connector', ids.aliceConn],
      ['agent', ids.aliceAgent],
      ['account', ids.coMember],
      ['account', ids.taskAssignPerson],
      ['account', ids.taskShepPerson],
      ['account', ids.taskVerifPerson],
      ['account', ids.taskAcctOwnerPerson],
      ['account', ids.projOwnerPerson],
      ['account', ids.repAuthorPerson],
      ['agent', ids.strangerAgent],
    ] as const) {
      const r = await httpGet(`${baseUrl}/access-map/neighbours?node=${kind}:${id}`, { cookie: aliceCookie });
      expect(`${kind}:${id}:${r.status}`).toBe(`${kind}:${id}:200`);
    }

    // 4. Report author erasure hides connection; hidden-principal always wins over Arm 3!
    expect((await httpGet(`${baseUrl}/access-map/neighbours?node=account:${ids.erasedAuthorPerson}`, { cookie: aliceCookie })).status).toBe(404);
    expect((await httpGet(`${baseUrl}/access-map/neighbours?node=account:${ids.hiddenPerson}`, { cookie: aliceCookie })).status).toBe(404);

    // 5. Parent Account above connected Agent only drawn when parent Account is itself connected
    expect((await httpGet(`${baseUrl}/access-map/neighbours?node=account:${ids.strangerParent}`, { cookie: aliceCookie })).status).toBe(404);
    const agRes = await httpGet(`${baseUrl}/access-map/neighbours?node=agent:${ids.strangerAgent}`, { cookie: aliceCookie });
    expect(agRes.status).toBe(200);
    expect(agRes.body.nodes.some((n: any) => n.id === `account:${ids.strangerParent}`)).toBe(false);

    // 6. R5 Paired test for E1264: Group gShared member-of vs non-member gMemberAuth
    const gBaseCat = await httpGet(`${baseUrl}/access-map/categories?node=group:${ids.gShared}`, { cookie: aliceCookie });
    expect(gBaseCat.body.categories.find((c: any) => c.edgeKind === 'member-of')?.count).toBe(2);

    const extraIds = Array.from({ length: 7 }, () => makeId());
    for (const [i, eid] of extraIds.entries()) {
      await mintHuman(eid, `${PREFIX}stranger_${i}`, 'user');
      await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [ids.gMemberAuth, eid]);
    }
    // Wait: memberOnly is in gMemberAuth (unconnected to alice), so adding 7 more unconnected people to gMemberAuth must keep gMemberAuth invisible on member-of for alice!
    await pool.query(`DELETE FROM group_members WHERE group_id = $1 AND account_principal_id = ANY($2::uuid[])`, [ids.gMemberAuth, extraIds]);
    const nmBase = await httpGet(`${baseUrl}/access-map/neighbours?node=group:${ids.gMemberAuth}`, { cookie: aliceCookie });
    const nmBaseCat = await httpGet(`${baseUrl}/access-map/categories?node=group:${ids.gMemberAuth}`, { cookie: aliceCookie });
    expect(nmBaseCat.body.categories.find((c: any) => c.edgeKind === 'member-of')?.count).toBe(0);
    expect(nmBase.body.edges).toEqual([]);
    for (const eid of extraIds) {
      await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [ids.gMemberAuth, eid]);
    }
    try {
      const nmAfter = await httpGet(`${baseUrl}/access-map/neighbours?node=group:${ids.gMemberAuth}`, { cookie: aliceCookie });
      const nmAfterCat = await httpGet(`${baseUrl}/access-map/categories?node=group:${ids.gMemberAuth}`, { cookie: aliceCookie });
      expect(stamp(nmAfter.raw)).toBe(stamp(nmBase.raw));
      expect(stamp(nmAfterCat.raw)).toBe(stamp(nmBaseCat.raw));
    } finally {
      await pool.query(`DELETE FROM group_members WHERE group_id = $1 AND account_principal_id = ANY($2::uuid[])`, [ids.gMemberAuth, extraIds]);
      await pool.query(`DELETE FROM principals WHERE id = ANY($1::uuid[])`, [extraIds]);
    }
  });

  it('E1264 Cost check on production-sized board: connected check over 1,500 Tasks stays fast (<500ms)', async () => {
    const bulkIdsRes = await pool.query(
      `INSERT INTO tasks (id, title, status, visibility, project_id, owner_principal_id)
       SELECT gen_random_uuid(), '${PREFIX}CostT_' || g::text, 'todo', 'private', $1, $2
         FROM generate_series(1, 1500) AS g
       RETURNING id::text AS id`,
      [ids.projHidden, ids.outsider],
    );
    const bulkIds = bulkIdsRes.rows.map((r: any) => String(r.id));
    try {
      const t0 = Date.now();
      const miss = await httpGet(`${baseUrl}/access-map/neighbours?node=account:${ids.outsider}`, { cookie: aliceCookie });
      const dt = Date.now() - t0;
      expect(miss.status).toBe(404);
      expect(dt).toBeLessThan(500);
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [bulkIds]);
    }
  });

  it('E1271 Live member sees own Groups grant/role/profile edges towards readable objects & type-wide scopes; bearers unchanged; why <= map + R5 paired', async () => {
    const grpCat = await httpGet(`${baseUrl}/access-map/categories?node=group:${ids.gMemberAuth}`, { cookie: memberOnlyCookie });
    expect(grpCat.status).toBe(200);
    const catMap = new Map((grpCat.body.categories as any[]).map((c) => [c.edgeKind, c.count]));
    // 1 exact grant (taskGroupGrant) + 2 wildcard grants (task, blueprint; hidden taskHiddenGroupGrant omitted!)
    expect(catMap.get('holds-grant')).toBe(3);
    // 1 readable object-role (taskGroupRole; archived taskHiddenGroupRole omitted!)
    expect(catMap.get('object-role')).toBe(1);
    // 1 visible profile (profVisible; profHiddenOnly omitted!)
    expect(catMap.get('profile-assignee')).toBe(1);

    const grpEdges = await httpGet(`${baseUrl}/access-map/neighbours?node=group:${ids.gMemberAuth}&limit=24`, { cookie: memberOnlyCookie });
    expect(grpEdges.status).toBe(200);
    const edgeTargets = new Set((grpEdges.body.edges as any[]).map((e) => e.to));
    expect(edgeTargets.has(`task:${ids.taskGroupRole}`)).toBe(true);
    expect(edgeTargets.has(`task:${ids.taskHiddenGroupRole}`)).toBe(false);
    expect(edgeTargets.has(`access-profile:${ids.profVisible}`)).toBe(true);
    expect(edgeTargets.has(`access-profile:${ids.profHiddenOnly}`)).toBe(false);
    const grantNodeIds = new Set((grpEdges.body.nodes as any[]).filter((n) => n.kind === 'grant').map((n) => n.id));
    expect(grantNodeIds.has(`grant:${ids.grantWildcardTask}`)).toBe(true);
    expect(grantNodeIds.has(`grant:${ids.grantWildcardBlueprint}`)).toBe(true);
    expect(grantNodeIds.size).toBe(3);

    // Direct access-profile seed + AM2-0 search: visible profile admitted, hidden-only profile omitted, bearer omitted
    const profNbr = await httpGet(`${baseUrl}/access-map/neighbours?node=access-profile:${ids.profVisible}`, { cookie: memberOnlyCookie });
    expect(profNbr.status).toBe(200);
    expect((profNbr.body.edges as any[]).some((e) => e.from === `group:${ids.gMemberAuth}`)).toBe(true);
    expect((await httpGet(`${baseUrl}/access-map/neighbours?node=access-profile:${ids.profHiddenOnly}`, { cookie: memberOnlyCookie })).status).toBe(404);
    expect((await httpGet(`${baseUrl}/access-map/neighbours?node=access-profile:${ids.profVisible}`, { authorization: memberBearer })).status).toBe(404);

    const profSearchMem = await httpGet(`${baseUrl}/access-map/search?q=${encodeURIComponent(`${PREFIX}Prof`)}&kinds=access-profile`, { cookie: memberOnlyCookie });
    expect(profSearchMem.status).toBe(200);
    expect((profSearchMem.body.nodes as any[]).map((n) => n.id)).toEqual([`access-profile:${ids.profVisible}`]);
    const profSearchBr = await httpGet(`${baseUrl}/access-map/search?q=${encodeURIComponent(`${PREFIX}Prof`)}&kinds=access-profile`, { authorization: memberBearer });
    expect(profSearchBr.status).toBe(200);
    expect(profSearchBr.body.nodes).toEqual([]);

    // Reverse direction (object -> group) for readable objects under E1271 vs bearer (0)
    const objRoleNbr = await httpGet(`${baseUrl}/access-map/neighbours?node=task:${ids.taskGroupRole}&edges=object-role`, { cookie: memberOnlyCookie });
    expect(objRoleNbr.status).toBe(200);
    expect((objRoleNbr.body.edges as any[]).some((e) => e.from === `group:${ids.gMemberAuth}`)).toBe(true);
    const brObjRole = await httpGet(`${baseUrl}/access-map/neighbours?node=task:${ids.taskGroupRole}&edges=object-role`, { authorization: memberBearer });
    expect(brObjRole.status).toBe(200);
    expect(brObjRole.body.edges).toEqual([]);

    const objGrantNbr = await httpGet(`${baseUrl}/access-map/neighbours?node=task:${ids.taskGroupGrant}&edges=holds-grant`, { cookie: memberOnlyCookie });
    expect(objGrantNbr.status).toBe(200);
    expect((objGrantNbr.body.nodes as any[]).some((n) => n.kind === 'grant' && n.attrs?.granteeId === ids.gMemberAuth)).toBe(true);
    const brObjGrant = await httpGet(`${baseUrl}/access-map/neighbours?node=task:${ids.taskGroupGrant}&edges=holds-grant`, { authorization: memberBearer });
    expect(brObjGrant.status).toBe(200);
    expect((brObjGrant.body.nodes as any[]).some((n) => n.kind === 'grant' && n.attrs?.granteeId === ids.gMemberAuth)).toBe(false);

    // Bearer without tasks:read loses task wildcard grant too
    // Note: bearers see ZERO Group authority regardless of scopes (unchanged!)
    const brCat = await httpGet(`${baseUrl}/access-map/categories?node=group:${ids.gMemberAuth}`, { authorization: memberBearer });
    const brMap = new Map((brCat.body.categories as any[]).map((c) => [c.edgeKind, c.count]));
    expect(brMap.get('holds-grant')).toBe(0);
    expect(brMap.get('object-role')).toBe(0);
    expect(brMap.get('profile-assignee')).toBe(0);

    // why <= map parity for memberOnly (via group grant, object role, profile) vs bearer
    for (const [objId, expectedSource] of [
      [ids.taskGroupGrant, 'group-grant'],
      [ids.taskGroupRole, 'object-role'],
      [ids.taskGroupProf, 'profile'],
    ] as const) {
      const whyMem = await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberOnly}&object=task:${objId}`, { cookie: memberOnlyCookie });
      expect(whyMem.status).toBe(200);
      const readV = whyMem.body.verdicts.find((v: any) => v.action === 'read');
      expect(readV?.allowed).toBe(true);
      expect((readV?.nominatedBy as any[]).some((e) => e.source === expectedSource && e.fromNodeId === `group:${ids.gMemberAuth}`)).toBe(true);
    }
    const whyBearer = await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberOnly}&object=task:${ids.taskGroupGrant}`, { authorization: memberBearer });
    expect(whyBearer.status).toBe(404);
    const whyBearerSelf = await httpGet(`${baseUrl}/access-map/why?principal=${memConnId}&object=task:${ids.taskGroupGrant}`, { authorization: memberBearer });
    expect(whyBearerSelf.status).toBe(200);
    const brReadV = whyBearerSelf.body.verdicts.find((v: any) => v.action === 'read');
    expect(Boolean(brReadV?.allowed)).toBe(false);
    expect(brReadV?.nominatedBy ?? []).toEqual([]);

    // R5 paired test: adding 7 hidden grants/roles/profiles to gMemberAuth changes nothing for memberOnly
    const hidTasks = Array.from({ length: 7 }, () => makeId());
    const hidGrants = Array.from({ length: 7 }, () => makeId());
    const snapMemCat = stamp(grpCat.raw);
    const snapMemNbr = stamp(grpEdges.raw);
    for (let i = 0; i < 7; i += 1) {
      await pool.query(
        `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access) VALUES ($1, $2, 'todo', 'private', $3, TRUE)`,
        [hidTasks[i], `${PREFIX}HidPair_${i}`, ids.projHidden],
      );
      await pool.query(
        `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'group', $2, 'task', $3, 'use')`,
        [hidGrants[i], ids.gMemberAuth, hidTasks[i]],
      );
    }
    try {
      const afterCat = await httpGet(`${baseUrl}/access-map/categories?node=group:${ids.gMemberAuth}`, { cookie: memberOnlyCookie });
      const afterNbr = await httpGet(`${baseUrl}/access-map/neighbours?node=group:${ids.gMemberAuth}&limit=24`, { cookie: memberOnlyCookie });
      expect(stamp(afterCat.raw)).toBe(snapMemCat);
      expect(stamp(afterNbr.raw)).toBe(snapMemNbr);
    } finally {
      await pool.query(`DELETE FROM grants WHERE id = ANY($1::uuid[])`, [hidGrants]);
      await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [hidTasks]);
    }
  });

  it('E1272 Tool-area audience edge: visible to Group members/stewards/root ONLY; hidden from outsiders & bearers; why <= map + R5 paired', async () => {
    // 1. Root sees both Groups on tool-area:knowledge
    const rootArea = await httpGet(`${baseUrl}/access-map/neighbours?node=tool-area:knowledge`, { cookie: rootCookie });
    expect(rootArea.status).toBe(200);
    const rootGroups = new Set((rootArea.body.edges as any[]).map((e) => e.from));
    expect(rootGroups.has(`group:${ids.gToolAreaMember}`)).toBe(true);
    expect(rootGroups.has(`group:${ids.gToolAreaHidden}`)).toBe(true);

    // 2. Live member (no edit tier) sees gToolAreaMember on tool-area:knowledge & group:gToolAreaMember, omits gToolAreaHidden
    const memArea = await httpGet(`${baseUrl}/access-map/neighbours?node=tool-area:knowledge`, { cookie: memberOnlyCookie });
    expect(memArea.status).toBe(200);
    expect((memArea.body.edges as any[]).map((e) => e.from)).toEqual([`group:${ids.gToolAreaMember}`]);

    const memAreaCat = await httpGet(`${baseUrl}/access-map/categories?node=tool-area:knowledge`, { cookie: memberOnlyCookie });
    expect(memAreaCat.body.categories.find((c: any) => c.edgeKind === 'tool-audience')?.count).toBe(1);

    const memGrp = await httpGet(`${baseUrl}/access-map/neighbours?node=group:${ids.gToolAreaMember}&edges=tool-audience`, { cookie: memberOnlyCookie });
    expect(memGrp.status).toBe(200);
    expect((memGrp.body.edges as any[]).map((e) => e.to)).toEqual(['tool-area:knowledge']);

    const memGrpCat = await httpGet(`${baseUrl}/access-map/categories?node=group:${ids.gToolAreaMember}`, { cookie: memberOnlyCookie });
    expect(memGrpCat.body.categories.find((c: any) => c.edgeKind === 'tool-audience')?.count).toBe(1);

    // 3. Non-member viewer (alice) sees NEITHER group on tool-area:knowledge
    const aliceArea = await httpGet(`${baseUrl}/access-map/neighbours?node=tool-area:knowledge`, { cookie: aliceCookie });
    expect(aliceArea.body.edges).toEqual([]);
    const aliceAreaCat = await httpGet(`${baseUrl}/access-map/categories?node=tool-area:knowledge`, { cookie: aliceCookie });
    expect(aliceAreaCat.body.categories.find((c: any) => c.edgeKind === 'tool-audience')?.count).toBe(0);

    // 4. Bearer (even though Account memberOnly IS a member of gToolAreaMember!) sees ZERO group tool-area edges!
    const brArea = await httpGet(`${baseUrl}/access-map/neighbours?node=tool-area:knowledge`, { authorization: memberBearer });
    expect(brArea.body.edges).toEqual([]);
    const brGrp = await httpGet(`${baseUrl}/access-map/neighbours?node=group:${ids.gToolAreaMember}&edges=tool-audience`, { authorization: memberBearer });
    expect(brGrp.body.edges).toEqual([]);

    // 5. why <= map for tool-area: memberOnly sees group edge; bearer sees basis word ONLY with 0 nominatedBy!
    const whyMem = await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberOnly}&object=tool-area:knowledge`, { cookie: memberOnlyCookie });
    expect(whyMem.status).toBe(200);
    expect(whyMem.body.verdicts[0]?.nominatedBy.map((e: any) => e.fromNodeId)).toContain(`group:${ids.gToolAreaMember}`);

    const whyBr = await httpGet(`${baseUrl}/access-map/why?principal=${memConnId}&object=tool-area:knowledge`, { authorization: memberBearer });
    expect(whyBr.status).toBe(200);
    expect(whyBr.body.verdicts[0]?.bases).toContain('tool-area:restricted-member');
    expect(whyBr.body.verdicts[0]?.nominatedBy).toEqual([]);

    // 6. R5 paired test: adding 7 restricted non-member Groups changes nothing for memberOnly, alice, or memberBearer
    const extraG = Array.from({ length: 7 }, () => makeId());
    const snapMem = stamp(memArea.raw);
    const snapAlice = stamp(aliceArea.raw);
    const snapBr = stamp(brArea.raw);
    for (const [i, gid] of extraG.entries()) {
      await pool.query(
        `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity) VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
        [gid, `group:${PREFIX}exg_${i}`, `${PREFIX}ExG_${i}`],
      );
      await pool.query(`INSERT INTO groups (id, name) VALUES ($1, $2)`, [gid, `${PREFIX}ExG_${i}`]);
      await pool.query(
        `INSERT INTO tool_area_audience_members (area, subject_type, subject_id, added_by_principal_id) VALUES ('knowledge', 'group', $1, $2)`,
        [gid, ids.rootAdmin],
      );
    }
    try {
      expect(stamp((await httpGet(`${baseUrl}/access-map/neighbours?node=tool-area:knowledge`, { cookie: memberOnlyCookie })).raw)).toBe(snapMem);
      expect(stamp((await httpGet(`${baseUrl}/access-map/neighbours?node=tool-area:knowledge`, { cookie: aliceCookie })).raw)).toBe(snapAlice);
      expect(stamp((await httpGet(`${baseUrl}/access-map/neighbours?node=tool-area:knowledge`, { authorization: memberBearer })).raw)).toBe(snapBr);
    } finally {
      await pool.query(`DELETE FROM tool_area_audience_members WHERE area = 'knowledge' AND subject_id = ANY($1::uuid[])`, [extraG]);
      await pool.query(`DELETE FROM groups WHERE id = ANY($1::uuid[])`, [extraG]);
      await pool.query(`DELETE FROM principals WHERE id = ANY($1::uuid[])`, [extraG]);
    }
  });

  it('E1272 / V-97: Tool-area non-self why probes (Account->own Connector allowed, non-self stranger/bearer 404, root non-self, R5 paired)', async () => {
    // 1. Non-self login session asking about its OWN child Connector (mayDiscloseMapAuthority allows descendant)
    const memToConn = await httpGet(`${baseUrl}/access-map/why?principal=${memConnId}&object=tool-area:knowledge`, { cookie: memberOnlyCookie });
    expect(memToConn.status).toBe(200);
    expect(memToConn.body.verdicts).toEqual([
      expect.objectContaining({
        action: 'use',
        allowed: true,
        bases: ['tool-area:restricted-member'],
        nominatedBy: [],
      }),
    ]);

    // 2. Non-self unrelated viewers & bearers are concealed with 404 ACCESS_MAP_NODE_NOT_FOUND
    for (const [url, headers] of [
      [`${baseUrl}/access-map/why?principal=${ids.memberOnly}&object=tool-area:knowledge`, { cookie: aliceCookie }],
      [`${baseUrl}/access-map/why?principal=${memConnId}&object=tool-area:knowledge`, { cookie: aliceCookie }],
      [`${baseUrl}/access-map/why?principal=${ids.memberOnly}&object=tool-area:knowledge`, { authorization: memberBearer }],
      [`${baseUrl}/access-map/why?principal=${ids.alice}&object=tool-area:knowledge`, { cookie: memberOnlyCookie }],
    ] as Array<[string, Record<string, string>]>) {
      const res = await httpGet(url, headers);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('ACCESS_MAP_NODE_NOT_FOUND');
    }

    // 3. Root non-self baseline: sees Group nomination on memberOnly, descendant membership on memConnId, and false on non-member alice
    const rootMem = await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberOnly}&object=tool-area:knowledge`, { cookie: rootCookie });
    expect(rootMem.status).toBe(200);
    expect(rootMem.body.verdicts[0]?.allowed).toBe(true);
    expect(rootMem.body.verdicts[0]?.nominatedBy.map((e: any) => e.fromNodeId)).toEqual([`group:${ids.gToolAreaMember}`]);

    const rootConn = await httpGet(`${baseUrl}/access-map/why?principal=${memConnId}&object=tool-area:knowledge`, { cookie: rootCookie });
    expect(rootConn.status).toBe(200);
    expect(rootConn.body.verdicts[0]?.allowed).toBe(true);
    expect(rootConn.body.verdicts[0]?.bases).toContain('tool-area:restricted-member');

    const rootAlice = await httpGet(`${baseUrl}/access-map/why?principal=${ids.alice}&object=tool-area:knowledge`, { cookie: rootCookie });
    expect(rootAlice.status).toBe(200);
    expect(rootAlice.body.verdicts[0]).toMatchObject({ action: 'use', allowed: false, bases: [], nominatedBy: [] });

    // 4. R5 paired invariance: adding 7 hidden restricted non-member Groups changes zero non-self answers
    const snapMemToConn = stamp(memToConn.raw);
    const snapAliceToMem = stamp((await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberOnly}&object=tool-area:knowledge`, { cookie: aliceCookie })).raw);
    const snapAliceToConn = stamp((await httpGet(`${baseUrl}/access-map/why?principal=${memConnId}&object=tool-area:knowledge`, { cookie: aliceCookie })).raw);
    const extraG = Array.from({ length: 7 }, () => makeId());
    for (const [i, gid] of extraG.entries()) {
      await pool.query(
        `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity) VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
        [gid, `group:${PREFIX}v97g_${i}`, `${PREFIX}V97G_${i}`],
      );
      await pool.query(`INSERT INTO groups (id, name) VALUES ($1, $2)`, [gid, `${PREFIX}V97G_${i}`]);
      await pool.query(
        `INSERT INTO tool_area_audience_members (area, subject_type, subject_id, added_by_principal_id) VALUES ('knowledge', 'group', $1, $2)`,
        [gid, ids.rootAdmin],
      );
    }
    try {
      expect(stamp((await httpGet(`${baseUrl}/access-map/why?principal=${memConnId}&object=tool-area:knowledge`, { cookie: memberOnlyCookie })).raw)).toBe(snapMemToConn);
      expect(stamp((await httpGet(`${baseUrl}/access-map/why?principal=${ids.memberOnly}&object=tool-area:knowledge`, { cookie: aliceCookie })).raw)).toBe(snapAliceToMem);
      expect(stamp((await httpGet(`${baseUrl}/access-map/why?principal=${memConnId}&object=tool-area:knowledge`, { cookie: aliceCookie })).raw)).toBe(snapAliceToConn);
    } finally {
      await pool.query(`DELETE FROM tool_area_audience_members WHERE area = 'knowledge' AND subject_id = ANY($1::uuid[])`, [extraG]);
      await pool.query(`DELETE FROM groups WHERE id = ANY($1::uuid[])`, [extraG]);
      await pool.query(`DELETE FROM principals WHERE id = ANY($1::uuid[])`, [extraG]);
    }
  });
});
