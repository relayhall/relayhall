/**
 * LENSES-c c2 (F2 subtask 2085756) - THE STEWARD GRANT ARM, AUTHZ amendment
 * AZ-A8 (ratified 2026-10-25, owner ruling E483, edits 1-3 and answers 1-4),
 * over a REAL PostgreSQL and the PRODUCTION router.
 *
 * It measures, on stored rows:
 *
 *   (1)  SA-1 admitted: a LIVE owner and a LIVE manager of G, on a login
 *        session, share an object they hold with G (project, skill, service;
 *        read, write, use, invoke); the row is origin steward, its grantee G,
 *        its grantor the steward; one step-up bound to ('group.steward_grant',
 *        G) is spent; a member of G now reaches the object.
 *   (2)  every refusal SA-1 names, each flipped alone: the standing (a
 *        session, a live owner or manager row, the Group), the body (no
 *        grantee key), clause 3 (admin, the wildcard, a type outside three),
 *        clause 4 (404 for absent and unreadable alike), clause 2 (the cap,
 *        and the request path's point decision for the conferred verb, so a
 *        viewer cannot confer write or use it holds but cannot exercise),
 *        clause 5 (the covering horizon), the duplicate, and the step-up; no
 *        refusal spends the token, nothing is written, each is audited
 *        steward.refuse with its condition.
 *   (3)  never widen: a held object whose access is later lost gives no new
 *        authority, an inert or removed steward is refused, /grants keeps
 *        root on every method, and no MCP tool reaches the arm.
 *   (4)  SA-4: any live steward of G revokes any steward-written row on G
 *        (answer 3), with its own step-up; a manual or creation-default row
 *        on G is refused by name, a row of another grantee is a 404.
 *   (5)  R-13: the cap agrees with the shipped selector predicate over a
 *        matrix of sources.
 *   (6)  Q7: a Project read or write share lands as an EXACT Group grant,
 *        which the request path's exact-only arm carries down to the
 *        Project's Tasks; so it stands on an exact live grant of the
 *        steward's own (directly or through a Group it belongs to) whose
 *        verb covers that reach, never on an Access-profile rule or a typed
 *        wildcard alone, and its horizon is that grant's. The exact source
 *        and the membership that carries it are held against a concurrent
 *        revoke.
 *   (U)  the standing holds the steward's member row against a concurrent
 *        member removal.
 *
 * DESTRUCTIVE: writes principals, groups, members, steward rows, projects,
 * skills, services, profiles, grants, step-up tokens and audit rows. It
 * refuses any deployment database and any non-local host, and FAILS - never
 * skips - without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the steward grant drill measures stored grant, steward, step-up '
    + 'and audit rows, so it never skips. Load database/init.sql into a disposable database, run npm run migrate, '
    + 'and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('Steward grant drill refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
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
const { authorizationRepository } = require('../services/AuthorizationRepository');
const { stewardGrantService, capSources } = require('../services/StewardGrantService');
const { MCP_TOOLS } = require('../mcp/registry');
const { insertGroupRow } = require('./support/groupRows');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(240_000);

const GRANT_ACT = 'group.steward_grant';
const REVOKE_ACT = 'group.steward_revoke';
const NEEDS_SESSION = 'STEWARD_GRANT_REQUIRES_SESSION';
const NEEDS_STEWARD = 'STEWARD_GRANT_REQUIRES_STEWARD';
const ABSENT_ID = '5f0c9a4e-0b7d-4c1a-9e2f-6d3b8a1c7e90';

let server: http.Server;
let origin: string;

interface Caller { label: string; principalId: string; headers: Record<string, string> }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');

async function makeAccount(role: string | null, label: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`c2sa-${label}-${tag()}`, role]);
  return String(result.rows[0].id);
}

async function sessionFor(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function person(label: string, role = 'editor'): Promise<Caller> {
  return sessionFor(label, await makeAccount(role, label));
}

/** A principal_api_key bearer HOLDING root (minted narrow, widened in raw SQL). */
async function rootBearerFor(label: string, accountId: string): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id)
     VALUES ('service', $1, $1, 'active', 'user', $2) RETURNING id`, [`c2sa-bearer-${tag()}`, accountId]);
  const bearerId = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: bearerId, scopes: ['principals:read'], label, transport: 'api' });
  await pool.query('UPDATE principals SET parent_principal_id = NULL WHERE id = $1', [bearerId]);
  await pool.query('UPDATE principal_credentials SET scopes = $2::jsonb WHERE id = $1', [issued.credentialId, JSON.stringify(['root'])]);
  principalService.invalidatePrincipals([bearerId]);
  return { label, principalId: bearerId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

/** A Connector under `owner` inheriting the owner's scopes and objects. */
async function connectorOf(owner: Caller): Promise<Caller> {
  const row = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'c2 steward grant drill connector', $3::jsonb) RETURNING id`,
    [`c2sa-connector-${tag()}`, owner.principalId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const id = String(row.rows[0].id);
  const credential = await principalService.issueCredential({
    principalId: id, transport: 'any', scopes: ['principals:read', 'projects:read', 'projects:write'],
  }, { handle: 'c2sa-fixture', authMethod: 'system' });
  return { label: 'connector', principalId: id, headers: { Authorization: `Bearer ${credential.fullKey}` } };
}

async function group(label: string): Promise<string> {
  return insertGroupRow(pool, { name: `c2sa ${label} ${tag()}`, description: 'c2 steward grant drill' });
}

async function join(groupId: string, accountId: string): Promise<void> {
  await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [groupId, accountId]);
}

async function leave(groupId: string, accountId: string): Promise<void> {
  await pool.query('DELETE FROM group_members WHERE group_id = $1 AND account_principal_id = $2', [groupId, accountId]);
}

async function steward(groupId: string, accountId: string, role: 'owner' | 'manager'): Promise<void> {
  await pool.query(
    `INSERT INTO group_stewards (group_id, account_principal_id, role, appointed_by_principal_id) VALUES ($1, $2, $3, $4)`,
    [groupId, accountId, role, ROOT.principalId]);
}

interface Team { G: string; owner: Caller; manager: Caller; member: Caller; outsider: Caller }

/** A Group with a live owner, a live manager, one plain member and one non-member (all editors). */
async function team(label: string): Promise<Team> {
  const G = await group(label);
  const owner = await person(`${label}-owner`);
  const manager = await person(`${label}-manager`);
  const member = await person(`${label}-member`);
  const outsider = await person(`${label}-outsider`);
  for (const id of [owner.principalId, manager.principalId, member.principalId]) await join(G, id);
  await steward(G, owner.principalId, 'owner');
  await steward(G, manager.principalId, 'manager');
  return { G, owner, manager, member, outsider };
}

async function project(label = 'project'): Promise<string> {
  const row = await pool.query(
    `INSERT INTO projects (name, status, visibility) VALUES ($1, 'active', 'private') RETURNING id`, [`c2sa ${label} ${tag()}`]);
  return String(row.rows[0].id);
}

async function skill(): Promise<string> {
  return String((await pool.query('INSERT INTO skills (name) VALUES ($1) RETURNING id', [`c2sa-skill-${tag()}`])).rows[0].id);
}

async function service(): Promise<string> {
  const slug = `c2sa-service-${tag()}`;
  return String((await pool.query(
    `INSERT INTO services (slug, name, description, kind, status) VALUES ($1, $1, 'c2 steward grant drill', 'service', 'published') RETURNING id`,
    [slug])).rows[0].id);
}

async function grantTo(granteeType: 'principal' | 'group', granteeId: string, resourceType: string, resourceId: string | null,
  verb: string, expiresAt: string | null = null, originValue = 'manual'): Promise<string> {
  return String((await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id, expires_at, origin)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [granteeType, granteeId, resourceType, resourceId, verb, ROOT.principalId, expiresAt, originValue])).rows[0].id);
}

/**
 * A row of origin steward written in raw SQL, standing in for one the act
 * wrote (it carries no grant.create audit row). Every such row is removed in
 * afterAll, so the one-writer pins of the suites that share this database
 * (lensesCreationDefaultLive, groupStewardsLive) see only the act's own rows.
 */
const PLANTED: string[] = [];
async function plantSteward(groupId: string, projectId: string): Promise<string> {
  const id = await grantTo('group', groupId, 'project', projectId, 'read', null, 'steward');
  PLANTED.push(id);
  return id;
}

async function profileOn(assigneeId: string, resourceType: string, selectorForm: string, ids: string[], verbs: string[]): Promise<string> {
  const profileId = String((await pool.query('INSERT INTO access_profiles (name, description) VALUES ($1, $2) RETURNING id',
    [`c2sa-profile-${tag()}`, 'c2 steward grant drill'])).rows[0].id);
  const versionId = String((await pool.query(
    'INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id', [profileId])).rows[0].id);
  await pool.query(`INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
                    VALUES ($1, $2, $3, $4::uuid[], $5::text[])`, [versionId, resourceType, selectorForm, ids, verbs]);
  await pool.query('UPDATE access_profiles SET published_version_id = $1 WHERE id = $2', [versionId, profileId]);
  await pool.query(`INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'principal', $2)`,
    [profileId, assigneeId]);
  return profileId;
}

async function stepUp(principalId: string, action: string, targetId: string): Promise<{ token: string; tokenId: string }> {
  const minted = await stepUpService.mint(principalId, action, targetId, 'password');
  return { token: minted.token, tokenId: minted.tokenId };
}

async function tokenLive(tokenId: string): Promise<boolean> {
  const row = await pool.query('SELECT consumed_at FROM step_up_tokens WHERE id = $1', [tokenId]);
  return row.rows.length === 1 && row.rows[0].consumed_at === null;
}

async function groupGrantRows(groupId: string): Promise<any[]> {
  return (await pool.query(
    `SELECT id, resource_type, resource_id, verb, origin, granted_by_principal_id, expires_at
       FROM grants WHERE grantee_type = 'group' AND grantee_id = $1 ORDER BY created_at, id`, [groupId])).rows;
}

async function refusals(groupId: string): Promise<any[]> {
  return (await pool.query(
    `SELECT metadata FROM audit_events WHERE action = 'steward.refuse' AND outcome = 'denied' AND resource_id = $1
      ORDER BY occurred_at, id`, [groupId])).rows.map((row: any) => row.metadata);
}

async function auditFor(action: string, grantId: string): Promise<any> {
  return (await pool.query(
    `SELECT metadata FROM audit_events WHERE action = $1 AND outcome = 'success' AND resource_id = $2 ORDER BY occurred_at DESC, id DESC LIMIT 1`,
    [action, grantId])).rows[0]?.metadata ?? null;
}

const share = (who: Caller, groupId: string, body: Record<string, unknown>) => call(who, 'POST', `/groups/${groupId}/grants`, body);
const unshare = (who: Caller, groupId: string, grantId: string, body: Record<string, unknown> = {}) =>
  call(who, 'DELETE', `/groups/${groupId}/grants/${grantId}`, body);

/** A write through the request path: PATCH /projects/{id} at its current revision. */
async function patchProject(who: Caller, projectId: string, description: string): Promise<Answer> {
  const revision = String((await pool.query('SELECT revision FROM projects WHERE id = $1', [projectId])).rows[0].revision);
  return call({ ...who, headers: { ...who.headers, 'If-Match': `"${revision}"` } }, 'PATCH', `/projects/${projectId}`, { description });
}

async function projectDescription(projectId: string): Promise<string | null> {
  return (await pool.query('SELECT description FROM projects WHERE id = $1', [projectId])).rows[0].description ?? null;
}

/** The request path's point decision for a plain editor Account (no route scope set: a login session). */
async function editorMayUse(principalId: string, skillId: string): Promise<boolean> {
  const actor = { principalId, handle: 'c2sa-editor', role: 'editor', scopes: null, authenticated: true, delegation: null };
  return (await authorizationRepository.authorizedIds(actor, 'skill', [skillId], 'use')).has(skillId);
}

/** Answers `code`, writes nothing on G, leaves the token live and audits steward.refuse with `condition`. */
async function expectRefused(answer: Answer, status: number, code: string, groupId: string, before: number,
  tokenId: string | null, condition: string): Promise<void> {
  expect({ status: answer.status, code: answer.json?.code }).toEqual({ status, code });
  expect((await groupGrantRows(groupId)).length).toBe(before);
  if (tokenId) expect(await tokenLive(tokenId)).toBe(true);
  expect((await refusals(groupId)).some((m) => m.refusal === code && m.condition === condition)).toBe(true);
}

let ROOT: Caller;
let OPERATOR: Caller;
let ROOT_BEARER: Caller;

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  ROOT = await person('root', 'admin');
  OPERATOR = await person('operator', 'operator');
  ROOT_BEARER = await rootBearerFor('c2sa-root-bearer', ROOT.principalId);
});

afterAll(async () => {
  if (PLANTED.length > 0) await pool.query('DELETE FROM grants WHERE id = ANY($1::uuid[])', [PLANTED]);
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

// ═════════════════════ (1) SA-1 admitted ═════════════════════

describe('(1) SA-1 - a live steward shares what it holds with its own Group', () => {
  it('admitted: a live owner shares read on a project it holds; origin steward, grantee G, grantor the owner; audited with standing and step-up; the token is spent; a member now reads it', async () => {
    const { G, owner, member } = await team('ok-owner');
    const P = await project('ok-owner');
    await grantTo('principal', owner.principalId, 'project', P, 'read');
    expect((await call(member, 'GET', `/projects/${P}`)).status).toBe(404);
    const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
    const answer = await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token });
    expect(answer.status).toBe(201);
    expect(answer.json).toMatchObject({ standing: 'group-owner', stepUpTokenId: tokenId,
      grant: { granteeType: 'group', granteeId: G, resourceType: 'project', resourceId: P, verb: 'read', origin: 'steward', expiresAt: null } });
    expect(answer.json.grant.grantedByPrincipalId).toBeUndefined();
    const rows = await groupGrantRows(G);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ resource_type: 'project', resource_id: P, verb: 'read', origin: 'steward',
      granted_by_principal_id: owner.principalId, expires_at: null });
    expect(await tokenLive(tokenId)).toBe(false);
    expect(await auditFor('grant.create', String(rows[0].id))).toMatchObject({
      origin: 'steward', groupId: G, deciderStanding: 'group-owner', stepUpTokenId: tokenId, horizon: null, via: 'rest',
    });
    expect((await call(member, 'GET', `/projects/${P}`)).status).toBe(200);
  });

  it('admitted: a live manager shares write it holds; standing group-manager', async () => {
    const { G, manager } = await team('ok-manager');
    const P = await project('ok-manager');
    await grantTo('principal', manager.principalId, 'project', P, 'write');
    const { token } = await stepUp(manager.principalId, GRANT_ACT, G);
    const answer = await share(manager, G, { resourceType: 'project', resourceId: P, verb: 'write', stepUpToken: token });
    expect(answer.status).toBe(201);
    expect(answer.json).toMatchObject({ standing: 'group-manager', grant: { verb: 'write', origin: 'steward' } });
  });

  it('admitted for a skill (use) and a service (invoke), each held by the owner', async () => {
    const { G, owner } = await team('ok-types');
    const S = await skill();
    const V = await service();
    await grantTo('principal', owner.principalId, 'skill', S, 'read');
    await grantTo('principal', owner.principalId, 'skill', S, 'use');
    await grantTo('principal', owner.principalId, 'service', V, 'invoke');
    for (const [type, id, verb] of [['skill', S, 'use'], ['service', V, 'invoke']]) {
      const { token } = await stepUp(owner.principalId, GRANT_ACT, G);
      const answer = await share(owner, G, { resourceType: type, resourceId: id, verb, stepUpToken: token });
      expect({ type, status: answer.status, origin: answer.json?.grant?.origin }).toEqual({ type, status: 201, origin: 'steward' });
    }
  });

  it('admitted through a write grant for read, through an Access profile with no expiry, and through a Group the owner belongs to (R-d)', async () => {
    const { G, owner } = await team('ok-sources');
    const viaWrite = await project('via-write');
    // A Project's read and write need an EXACT grant source (section (6)); an
    // Access profile is a source for the types no exact-only arm reads, a Skill here.
    const viaProfile = await skill();
    const viaGroup = await project('via-group');
    await grantTo('principal', owner.principalId, 'project', viaWrite, 'write');
    await profileOn(owner.principalId, 'skill', 'exact', [viaProfile], ['read']);
    const G2 = await group('ok-sources-other');
    await join(G2, owner.principalId);
    await grantTo('group', G2, 'project', viaGroup, 'read');
    for (const [type, P] of [['project', viaWrite], ['skill', viaProfile], ['project', viaGroup]]) {
      const { token } = await stepUp(owner.principalId, GRANT_ACT, G);
      const answer = await share(owner, G, { resourceType: type, resourceId: P, verb: 'read', stepUpToken: token });
      expect({ P, status: answer.status }).toEqual({ P, status: 201 });
    }
  });
});

// ═════════════════════ (2) SA-1 refusals ═════════════════════

describe('(2) SA-1 - every condition, flipped alone, refuses by name', () => {
  it('a plain member, an outsider, an owner of another Group, root and an operator session are STEWARD_GRANT_REQUIRES_STEWARD; nothing written, the token live, audited', async () => {
    const { G, owner, member, outsider } = await team('standing');
    const other = await team('standing-other');
    const P = await project('standing');
    for (const who of [member, outsider, other.owner, ROOT, OPERATOR, owner]) {
      await grantTo('principal', who.principalId, 'project', P, 'read').catch(() => undefined);
    }
    for (const who of [member, outsider, other.owner, ROOT, OPERATOR]) {
      const { token, tokenId } = await stepUp(who.principalId, GRANT_ACT, G);
      const answer = await share(who, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token });
      await expectRefused(answer, 403, NEEDS_STEWARD, G, 0, tokenId, 'steward');
    }
  });

  it('an inert owner (left the Group) is refused; back in the Group, the same owner shares', async () => {
    const { G, owner } = await team('inert');
    const P = await project('inert');
    await grantTo('principal', owner.principalId, 'project', P, 'read');
    await leave(G, owner.principalId);
    const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
    await expectRefused(await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token }),
      403, NEEDS_STEWARD, G, 0, tokenId, 'steward');
    await join(G, owner.principalId);
    expect((await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token })).status).toBe(201);
  });

  it('a removed steward is refused, and so is an owner promoted to operator (an elevated role makes the row inert)', async () => {
    const { G, owner, manager } = await team('removed');
    const P = await project('removed');
    await grantTo('principal', owner.principalId, 'project', P, 'read');
    await grantTo('principal', manager.principalId, 'project', P, 'read');
    await pool.query('DELETE FROM group_stewards WHERE group_id = $1 AND account_principal_id = $2', [G, manager.principalId]);
    const removed = await stepUp(manager.principalId, GRANT_ACT, G);
    await expectRefused(await share(manager, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: removed.token }),
      403, NEEDS_STEWARD, G, 0, removed.tokenId, 'steward');
    await pool.query(`UPDATE principals SET role = 'operator' WHERE id = $1`, [owner.principalId]);
    principalService.invalidatePrincipals([owner.principalId]);
    const promoted = await stepUp(owner.principalId, GRANT_ACT, G);
    const answer = await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: promoted.token });
    await pool.query(`UPDATE principals SET role = 'editor' WHERE id = $1`, [owner.principalId]);
    principalService.invalidatePrincipals([owner.principalId]);
    await expectRefused(answer, 403, NEEDS_STEWARD, G, 0, promoted.tokenId, 'steward');
  });

  it('a service Account holding a live owner row, and a caller acting through a chain, are not a person acting as itself', async () => {
    const G = await group('service-holder');
    const holder = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, purpose)
       VALUES ('service', $1, $1, 'active', 'user', 'c2 steward grant drill service Account') RETURNING id`, [`c2sa-svc-${tag()}`])).rows[0].id);
    await join(G, holder);
    await steward(G, holder, 'owner');
    const human = await person('chain-holder');
    await join(G, human.principalId);
    await steward(G, human.principalId, 'owner');
    for (const caller of [
      { authMethod: 'session', principalId: holder, chainLength: 1 },
      { authMethod: 'session', principalId: human.principalId, chainLength: 2 },
    ]) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const outcome = await stewardGrantService.requireStewardStanding(client, G, caller, 'drill').catch((e: unknown) => e);
        expect({ caller, code: (outcome as any)?.code }).toEqual({ caller, code: NEEDS_STEWARD });
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }
  });

  it("an absent Group answers the steward code, so the gate is no existence oracle", async () => {
    const owner = await person('absent-group');
    const answer = await share(owner, ABSENT_ID, { resourceType: 'project', resourceId: ABSENT_ID, verb: 'read' });
    expect({ status: answer.status, code: answer.json?.code }).toEqual({ status: 403, code: NEEDS_STEWARD });
  });

  it("a bearer holding root and the owner's own Connector are STEWARD_GRANT_REQUIRES_SESSION, audited, the token live", async () => {
    const { G, owner } = await team('bearer');
    const P = await project('bearer');
    await grantTo('principal', owner.principalId, 'project', P, 'read');
    const connector = await connectorOf(owner);
    for (const who of [ROOT_BEARER, connector]) {
      const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
      const answer = await share(who, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token });
      await expectRefused(answer, 403, NEEDS_SESSION, G, 0, tokenId, 'session');
    }
  });

  it('a body naming a grantee (granteeType, granteeId) is UNKNOWN_FIELD, audited, so the grantee is always this Group', async () => {
    const { G, owner, member } = await team('grantee');
    const P = await project('grantee');
    await grantTo('principal', owner.principalId, 'project', P, 'read');
    const other = await group('grantee-other');
    for (const extra of [{ granteeType: 'principal' }, { granteeId: member.principalId }, { granteeId: other }]) {
      const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
      const answer = await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token, ...extra });
      await expectRefused(answer, 400, 'UNKNOWN_FIELD', G, 0, tokenId, 'body');
    }
    expect(await groupGrantRows(other)).toEqual([]);
  });

  it('clause 3: admin is STEWARD_GRANT_VERB_REFUSED, a NULL or absent resourceId is STEWARD_GRANT_WILDCARD_REFUSED, and task, report, phase, personality and surface are STEWARD_GRANT_TYPE_REFUSED', async () => {
    const { G, owner } = await team('clause3');
    const P = await project('clause3');
    await grantTo('principal', owner.principalId, 'project', P, 'admin');
    const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
    await expectRefused(await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'admin', stepUpToken: token }),
      422, 'STEWARD_GRANT_VERB_REFUSED', G, 0, tokenId, 'verb');
    await expectRefused(await share(owner, G, { resourceType: 'project', resourceId: null, verb: 'read', stepUpToken: token }),
      422, 'STEWARD_GRANT_WILDCARD_REFUSED', G, 0, tokenId, 'wildcard');
    await expectRefused(await share(owner, G, { resourceType: 'project', verb: 'read', stepUpToken: token }),
      422, 'STEWARD_GRANT_WILDCARD_REFUSED', G, 0, tokenId, 'wildcard');
    for (const type of ['task', 'report', 'phase', 'personality', 'surface', 'plugin', 'blueprint']) {
      await expectRefused(await share(owner, G, { resourceType: type, resourceId: P, verb: 'read', stepUpToken: token }),
        422, 'STEWARD_GRANT_TYPE_REFUSED', G, 0, tokenId, 'resource_type');
    }
  });

  it('clause 4: an absent object and an existing object the owner cannot read answer the SAME 404 body', async () => {
    const { G, owner } = await team('clause4');
    const hidden = await project('clause4-hidden');
    const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
    const absent = await share(owner, G, { resourceType: 'project', resourceId: ABSENT_ID, verb: 'read', stepUpToken: token });
    const unreadable = await share(owner, G, { resourceType: 'project', resourceId: hidden, verb: 'read', stepUpToken: token });
    await expectRefused(absent, 404, 'STEWARD_GRANT_TARGET_NOT_FOUND', G, 0, tokenId, 'target');
    await expectRefused(unreadable, 404, 'STEWARD_GRANT_TARGET_NOT_FOUND', G, 0, tokenId, 'target');
    expect(unreadable.text).toBe(absent.text);
  });

  it('clause 2: a steward that reads a project shares read but not write, and a skill it reads but cannot use is not shared for use (STEWARD_GRANT_CONTENT_CAP)', async () => {
    const { G, owner } = await team('cap');
    const P = await project('cap');
    const S = await skill();
    await grantTo('principal', owner.principalId, 'project', P, 'read');
    await grantTo('principal', owner.principalId, 'skill', S, 'read');
    const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
    await expectRefused(await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'write', stepUpToken: token }),
      403, 'STEWARD_GRANT_CONTENT_CAP', G, 0, tokenId, 'content_cap');
    await expectRefused(await share(owner, G, { resourceType: 'skill', resourceId: S, verb: 'use', stepUpToken: token }),
      403, 'STEWARD_GRANT_CONTENT_CAP', G, 0, tokenId, 'content_cap');
    const refused = (await refusals(G)).filter((m) => m.refusal === 'STEWARD_GRANT_CONTENT_CAP');
    expect(JSON.stringify(refused)).not.toMatch(/lacks|missing/);
  });

  it('clause 2: an expired write grant is no source, and an object the steward reads only as its person owner is not shared', async () => {
    const { G, owner } = await team('cap-expired');
    const P = await project('cap-expired');
    await grantTo('principal', owner.principalId, 'project', P, 'read');
    await grantTo('principal', owner.principalId, 'project', P, 'write', new Date(Date.now() - 60_000).toISOString());
    const owned = await project('cap-owned');
    await pool.query('UPDATE projects SET owner_principal_id = $1 WHERE id = $2', [owner.principalId, owned]);
    const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
    await expectRefused(await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'write', stepUpToken: token }),
      403, 'STEWARD_GRANT_CONTENT_CAP', G, 0, tokenId, 'content_cap');
    await expectRefused(await share(owner, G, { resourceType: 'project', resourceId: owned, verb: 'read', stepUpToken: token }),
      403, 'STEWARD_GRANT_CONTENT_CAP', G, 0, tokenId, 'content_cap');
  });

  it('clause 2 and the role ceiling: a viewer owner and a viewer manager holding write on a project and use on a skill, which they cannot exercise, are STEWARD_GRANT_CONTENT_CAP; the editor member gets no access', async () => {
    const G = await group('ceiling');
    const viewerOwner = await person('ceiling-viewer-owner', 'viewer');
    const viewerManager = await person('ceiling-viewer-manager', 'viewer');
    const member = await person('ceiling-editor-member');
    for (const id of [viewerOwner.principalId, viewerManager.principalId, member.principalId]) await join(G, id);
    await steward(G, viewerOwner.principalId, 'owner');
    await steward(G, viewerManager.principalId, 'manager');
    const P = await project('ceiling');
    const S = await skill();
    for (const who of [viewerOwner, viewerManager]) {
      await grantTo('principal', who.principalId, 'project', P, 'write');
      await grantTo('principal', who.principalId, 'skill', S, 'read');
      await grantTo('principal', who.principalId, 'skill', S, 'use');
    }
    const description = await projectDescription(P);
    // The sources are live (the cap's seams find them), yet the request path refuses the viewer its own write.
    for (const who of [viewerOwner, viewerManager]) {
      expect((await capSources(pool, who.principalId, 'project', P, 'write')).length).toBeGreaterThan(0);
      expect((await capSources(pool, who.principalId, 'skill', S, 'use')).length).toBeGreaterThan(0);
      expect({ who: who.label, status: (await patchProject(who, P, `${who.label} write`)).status }).toEqual({ who: who.label, status: 403 });
    }
    expect((await patchProject(member, P, 'member write before')).status).toBe(404);
    for (const who of [viewerOwner, viewerManager]) {
      const { token, tokenId } = await stepUp(who.principalId, GRANT_ACT, G);
      await expectRefused(await share(who, G, { resourceType: 'project', resourceId: P, verb: 'write', stepUpToken: token }),
        403, 'STEWARD_GRANT_CONTENT_CAP', G, 0, tokenId, 'content_cap_decision');
      await expectRefused(await share(who, G, { resourceType: 'skill', resourceId: S, verb: 'use', stepUpToken: token }),
        403, 'STEWARD_GRANT_CONTENT_CAP', G, 0, tokenId, 'content_cap_decision');
    }
    expect((await patchProject(member, P, 'member write after')).status).toBe(404);
    expect((await call(member, 'GET', `/projects/${P}`)).status).toBe(404);
    expect(await editorMayUse(member.principalId, S)).toBe(false);
    expect(await projectDescription(P)).toBe(description);
  });

  it('within the role ceiling a share is admitted: the viewer owner shares read it holds through write, an editor manager with the same sources shares write and use, and the editor member writes only after the write share', async () => {
    const G = await group('ceiling-ok');
    const viewerOwner = await person('ceiling-ok-viewer-owner', 'viewer');
    const editorManager = await person('ceiling-ok-editor-manager');
    const member = await person('ceiling-ok-editor-member');
    for (const id of [viewerOwner.principalId, editorManager.principalId, member.principalId]) await join(G, id);
    await steward(G, viewerOwner.principalId, 'owner');
    await steward(G, editorManager.principalId, 'manager');
    const P = await project('ceiling-ok');
    const S = await skill();
    for (const who of [viewerOwner, editorManager]) {
      await grantTo('principal', who.principalId, 'project', P, 'write');
      await grantTo('principal', who.principalId, 'skill', S, 'read');
      await grantTo('principal', who.principalId, 'skill', S, 'use');
    }
    const read = await share(viewerOwner, G, { resourceType: 'project', resourceId: P, verb: 'read',
      stepUpToken: (await stepUp(viewerOwner.principalId, GRANT_ACT, G)).token });
    expect({ status: read.status, standing: read.json?.standing, verb: read.json?.grant?.verb })
      .toEqual({ status: 201, standing: 'group-owner', verb: 'read' });
    expect((await call(member, 'GET', `/projects/${P}`)).status).toBe(200);
    expect((await patchProject(member, P, 'member write on read')).status).toBe(403);
    expect(await editorMayUse(member.principalId, S)).toBe(false);
    for (const [type, id, verb] of [['project', P, 'write'], ['skill', S, 'use']]) {
      const answer = await share(editorManager, G, { resourceType: type, resourceId: id, verb,
        stepUpToken: (await stepUp(editorManager.principalId, GRANT_ACT, G)).token });
      expect({ type, status: answer.status, standing: answer.json?.standing, verb: answer.json?.grant?.verb })
        .toEqual({ type, status: 201, standing: 'group-manager', verb });
    }
    expect((await patchProject(member, P, 'member write on write')).status).toBe(200);
    expect(await projectDescription(P)).toBe('member write on write');
    expect(await editorMayUse(member.principalId, S)).toBe(true);
  });

  it('clause 5: under a source expiring at T, no expiry and T + 1 h are STEWARD_GRANT_BEYOND_HORIZON naming T, and T - 1 h is admitted', async () => {
    const { G, owner } = await team('horizon');
    const P = await project('horizon');
    const T = new Date(Date.now() + 3 * 3600_000);
    await grantTo('principal', owner.principalId, 'project', P, 'read', T.toISOString());
    const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
    const none = await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token });
    await expectRefused(none, 422, 'STEWARD_GRANT_BEYOND_HORIZON', G, 0, tokenId, 'horizon');
    expect(none.json.details).toMatchObject({ horizon: T.toISOString() });
    await expectRefused(await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token,
      expiresAt: new Date(T.getTime() + 3600_000).toISOString() }), 422, 'STEWARD_GRANT_BEYOND_HORIZON', G, 0, tokenId, 'horizon');
    const inside = new Date(T.getTime() - 3600_000).toISOString();
    const answer = await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token, expiresAt: inside });
    expect(answer.status).toBe(201);
    expect(new Date((await groupGrantRows(G))[0].expires_at).toISOString()).toBe(inside);
  });

  it('clause 5: the horizon is the LATEST source, and an unexpiring profile source admits no expiry beside an expiring grant (A-L47)', async () => {
    const { G, owner } = await team('horizon-max');
    const P = await project('horizon-max');
    // The mixed case on a Skill: a Project's horizon comes from its exact grants alone (section (6)).
    const Q = await skill();
    const early = new Date(Date.now() + 3600_000);
    const late = new Date(Date.now() + 5 * 3600_000);
    await grantTo('principal', owner.principalId, 'project', P, 'read', early.toISOString());
    await grantTo('principal', owner.principalId, 'project', P, 'write', late.toISOString());
    await grantTo('principal', owner.principalId, 'skill', Q, 'read', early.toISOString());
    await profileOn(owner.principalId, 'skill', 'exact', [Q], ['read']);
    const first = await stepUp(owner.principalId, GRANT_ACT, G);
    const between = new Date(early.getTime() + 3600_000).toISOString();
    expect((await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: first.token, expiresAt: between })).status).toBe(201);
    const second = await stepUp(owner.principalId, GRANT_ACT, G);
    expect((await share(owner, G, { resourceType: 'skill', resourceId: Q, verb: 'read', stepUpToken: second.token })).status).toBe(201);
  });

  it('a duplicate share is GRANT_EXISTS before the step-up, the token live', async () => {
    const { G, owner } = await team('duplicate');
    const P = await project('duplicate');
    await grantTo('principal', owner.principalId, 'project', P, 'read');
    await grantTo('group', G, 'project', P, 'read');
    const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
    await expectRefused(await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token }),
      409, 'GRANT_EXISTS', G, 1, tokenId, 'exists');
  });

  it('a missing, replayed, other-Group or revoke-bound token is STEP_UP_REQUIRED with the challenge, and nothing is written', async () => {
    const { G, owner } = await team('tokens');
    const G2 = await group('tokens-other');
    const P = await project('tokens');
    await grantTo('principal', owner.principalId, 'project', P, 'read');
    const body = { resourceType: 'project', resourceId: P, verb: 'read' };
    const missing = await share(owner, G, body);
    expect({ status: missing.status, code: missing.json?.code }).toEqual({ status: 403, code: 'STEP_UP_REQUIRED' });
    expect(missing.json.stepUp).toMatchObject({ action: GRANT_ACT, targetId: G });
    for (const [action, target] of [[GRANT_ACT, G2], [REVOKE_ACT, G]]) {
      const { token, tokenId } = await stepUp(owner.principalId, action, target);
      await expectRefused(await share(owner, G, { ...body, stepUpToken: token }), 403, 'STEP_UP_REQUIRED', G, 0, tokenId, 'step_up');
    }
    const used = await stepUp(owner.principalId, GRANT_ACT, G);
    expect((await share(owner, G, { ...body, stepUpToken: used.token })).status).toBe(201);
    await pool.query(`DELETE FROM grants WHERE grantee_type = 'group' AND grantee_id = $1`, [G]);
    await expectRefused(await share(owner, G, { ...body, stepUpToken: used.token }), 403, 'STEP_UP_REQUIRED', G, 0, null, 'step_up');
  });

  it('no refusal spends the token: ONE token survives a body, a type, a 404, a cap and a duplicate refusal, then shares', async () => {
    const { G, owner } = await team('survives');
    const P = await project('survives');
    const D = await project('survives-dup');
    await grantTo('principal', owner.principalId, 'project', P, 'read');
    await grantTo('principal', owner.principalId, 'project', D, 'read');
    await grantTo('group', G, 'project', D, 'read');
    const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
    await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token, granteeId: G });
    await share(owner, G, { resourceType: 'task', resourceId: P, verb: 'read', stepUpToken: token });
    await share(owner, G, { resourceType: 'project', resourceId: ABSENT_ID, verb: 'read', stepUpToken: token });
    await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'write', stepUpToken: token });
    await share(owner, G, { resourceType: 'project', resourceId: D, verb: 'read', stepUpToken: token });
    expect(await tokenLive(tokenId)).toBe(true);
    expect((await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token })).status).toBe(201);
    expect(await tokenLive(tokenId)).toBe(false);
  });
});

// ═════════════════════ (3) never widen ═════════════════════

describe('(3) never widen', () => {
  it('a held object whose access is later lost gives no new authority: the next share is refused, and the earlier row stays (clause 11 residue)', async () => {
    const { G, owner } = await team('lost');
    const P = await project('lost');
    const readGrant = await grantTo('principal', owner.principalId, 'project', P, 'read');
    await grantTo('principal', owner.principalId, 'project', P, 'use');
    const first = await stepUp(owner.principalId, GRANT_ACT, G);
    expect((await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'use', stepUpToken: first.token })).status).toBe(201);
    await pool.query('DELETE FROM grants WHERE id = $1', [readGrant]);
    await pool.query(`DELETE FROM grants WHERE grantee_type = 'principal' AND grantee_id = $1 AND verb = 'use'`, [owner.principalId]);
    const second = await stepUp(owner.principalId, GRANT_ACT, G);
    await expectRefused(await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: second.token }),
      404, 'STEWARD_GRANT_TARGET_NOT_FOUND', G, 1, second.tokenId, 'target');
    expect((await groupGrantRows(G)).map((row) => row.verb)).toEqual(['use']);
  });

  it('/grants keeps root on every method: a live owner session is refused POST /grants for its Group and DELETE /grants/:id for its own steward row', async () => {
    const { G, owner } = await team('grants-root');
    const P = await project('grants-root');
    await grantTo('principal', owner.principalId, 'project', P, 'read');
    const { token } = await stepUp(owner.principalId, GRANT_ACT, G);
    const made = await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token });
    expect(made.status).toBe(201);
    const direct = await call(owner, 'POST', '/grants', { granteeType: 'group', granteeId: G, resourceType: 'project', resourceId: P, verb: 'use' });
    expect(direct.status).toBe(403);
    expect((await call(owner, 'DELETE', `/grants/${made.json.grant.id}`)).status).toBe(403);
    expect((await call(owner, 'GET', '/grants')).status).toBe(403);
    expect((await groupGrantRows(G)).map((row) => row.verb)).toEqual(['read']);
  });

  it('SR-2 shows the steward row to a live steward, origin steward and no grantor', async () => {
    const { G, owner, manager } = await team('sr2');
    const P = await project('sr2');
    await grantTo('principal', owner.principalId, 'project', P, 'read');
    const { token } = await stepUp(owner.principalId, GRANT_ACT, G);
    expect((await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token })).status).toBe(201);
    const read = await call(manager, 'GET', `/groups/${G}/grants`);
    expect(read.status).toBe(200);
    expect(read.json.grants).toEqual([expect.objectContaining({ resourceId: P, origin: 'steward' })]);
    expect(read.json.grants[0].grantedByPrincipalId).toBeUndefined();
  });

  it('MCP: no tool names the steward grant arm or reaches /groups', () => {
    const names = MCP_TOOLS.map((tool: { name: string }) => tool.name);
    expect(names.length).toBeGreaterThan(20);
    expect(names.filter((name: string) => /steward|group_grant|_group_/.test(name))).toEqual([]);
  });
});

// ═════════════════════ (4) SA-4 ═════════════════════

describe('(4) SA-4 - any live steward revokes a steward-written row on its Group', () => {
  it("admitted both ways: the owner revokes the manager's row and the manager revokes the owner's; audited with standing and step-up; the token is spent", async () => {
    const { G, owner, manager } = await team('revoke-ok');
    const P = await project('revoke-ok');
    const Q = await project('revoke-ok-2');
    for (const who of [owner, manager]) {
      await grantTo('principal', who.principalId, 'project', P, 'read');
      await grantTo('principal', who.principalId, 'project', Q, 'read');
    }
    const byManager = await share(manager, G, { resourceType: 'project', resourceId: P, verb: 'read',
      stepUpToken: (await stepUp(manager.principalId, GRANT_ACT, G)).token });
    const byOwner = await share(owner, G, { resourceType: 'project', resourceId: Q, verb: 'read',
      stepUpToken: (await stepUp(owner.principalId, GRANT_ACT, G)).token });
    expect([byManager.status, byOwner.status]).toEqual([201, 201]);
    for (const [who, made, standing] of [[owner, byManager, 'group-owner'], [manager, byOwner, 'group-manager']] as Array<[Caller, Answer, string]>) {
      const { token, tokenId } = await stepUp(who.principalId, REVOKE_ACT, G);
      const answer = await unshare(who, G, made.json.grant.id, { stepUpToken: token });
      expect(answer.status).toBe(200);
      expect(answer.json).toMatchObject({ standing, stepUpTokenId: tokenId, revoked: { id: made.json.grant.id, origin: 'steward' } });
      expect(await tokenLive(tokenId)).toBe(false);
      expect(await auditFor('grant.revoke', made.json.grant.id)).toMatchObject({
        origin: 'steward', groupId: G, deciderStanding: standing, stepUpTokenId: tokenId, via: 'rest',
      });
    }
    expect(await groupGrantRows(G)).toEqual([]);
  });

  it('a manual row and a creation-default row on the Group are STEWARD_REVOKE_ORIGIN_REFUSED, the row kept, the token live', async () => {
    const { G, owner } = await team('revoke-origin');
    const P = await project('revoke-origin');
    const manual = await grantTo('group', G, 'project', P, 'read');
    const fromDefault = await grantTo('group', G, 'project', P, 'write', null, 'creation-default');
    for (const id of [manual, fromDefault]) {
      const { token, tokenId } = await stepUp(owner.principalId, REVOKE_ACT, G);
      await expectRefused(await unshare(owner, G, id, { stepUpToken: token }), 403, 'STEWARD_REVOKE_ORIGIN_REFUSED', G, 2, tokenId, 'origin');
    }
  });

  it('a steward row of another Group, a principal grant and an absent id are STEWARD_GRANT_NOT_FOUND on this Group, nothing removed', async () => {
    const { G, owner } = await team('revoke-projection');
    const other = await team('revoke-projection-other');
    const P = await project('revoke-projection');
    const elsewhere = await plantSteward(other.G, P);
    const personal = await grantTo('principal', owner.principalId, 'project', P, 'read');
    for (const id of [elsewhere, personal, ABSENT_ID]) {
      const { token, tokenId } = await stepUp(owner.principalId, REVOKE_ACT, G);
      await expectRefused(await unshare(owner, G, id, { stepUpToken: token }), 404, 'STEWARD_GRANT_NOT_FOUND', G, 0, tokenId, 'projection');
    }
    expect((await pool.query('SELECT count(*)::int AS n FROM grants WHERE id = ANY($1::uuid[])', [[elsewhere, personal]])).rows[0].n).toBe(2);
  });

  it('a plain member, an inert steward and root are STEWARD_GRANT_REQUIRES_STEWARD; a bearer holding root is STEWARD_GRANT_REQUIRES_SESSION; the row kept', async () => {
    const { G, manager, member } = await team('revoke-standing');
    const P = await project('revoke-standing');
    const row = await plantSteward(G, P);
    await leave(G, manager.principalId);
    for (const who of [member, manager, ROOT]) {
      const { token, tokenId } = await stepUp(who.principalId, REVOKE_ACT, G);
      await expectRefused(await unshare(who, G, row, { stepUpToken: token }), 403, NEEDS_STEWARD, G, 1, tokenId, 'steward');
    }
    await expectRefused(await unshare(ROOT_BEARER, G, row), 403, NEEDS_SESSION, G, 1, null, 'session');
  });

  it('a missing or grant-bound token is STEP_UP_REQUIRED with the challenge; a body key other than stepUpToken is UNKNOWN_FIELD', async () => {
    const { G, owner } = await team('revoke-tokens');
    const P = await project('revoke-tokens');
    const row = await plantSteward(G, P);
    const missing = await unshare(owner, G, row);
    expect({ status: missing.status, code: missing.json?.code }).toEqual({ status: 403, code: 'STEP_UP_REQUIRED' });
    expect(missing.json.stepUp).toMatchObject({ action: REVOKE_ACT, targetId: G });
    const wrong = await stepUp(owner.principalId, GRANT_ACT, G);
    await expectRefused(await unshare(owner, G, row, { stepUpToken: wrong.token }), 403, 'STEP_UP_REQUIRED', G, 1, wrong.tokenId, 'step_up');
    await expectRefused(await unshare(owner, G, row, { reason: 'x' }), 400, 'UNKNOWN_FIELD', G, 1, null, 'body');
  });
});

// ═════════════════════ (5) R-13 ═════════════════════

describe('(5) R-13 - the cap agrees with the shipped selector predicate', () => {
  it('over grant, Group, wildcard, profile exact, all-of-type, all-except, expired, admin and write sources, capSources is non-empty exactly where the selector predicate admits', async () => {
    const a = await makeAccount('editor', 'r13');
    const G2 = await group('r13');
    await join(G2, a);
    const P = Array.from({ length: 9 }, () => '');
    for (let i = 0; i < P.length; i += 1) P[i] = await project(`r13-${i}`);
    await grantTo('principal', a, 'project', P[0], 'read');
    await grantTo('group', G2, 'project', P[1], 'read');
    await grantTo('principal', a, 'project', P[2], 'admin');
    await grantTo('principal', a, 'project', P[3], 'write');
    await grantTo('principal', a, 'project', P[4], 'read', new Date(Date.now() - 60_000).toISOString());
    await profileOn(a, 'project', 'exact', [P[5]], ['read', 'use']);
    await profileOn(a, 'project', 'all-except', [P[6]], ['invoke']);
    const S = await skill();
    await grantTo('principal', a, 'skill', null, 'use');
    const V = await service();
    await profileOn(a, 'service', 'all-of-type', [], ['invoke']);
    const actor = { principalId: a, handle: 'r13', role: 'editor', scopes: ['projects:read', 'skills:read', 'services:read'], authenticated: true, delegation: null };
    const cases: Array<[string, string, string]> = [];
    for (const id of P) for (const verb of ['read', 'write', 'use', 'invoke']) cases.push(['project', id, verb]);
    for (const verb of ['read', 'use']) cases.push(['skill', S, verb]);
    for (const verb of ['read', 'invoke']) cases.push(['service', V, verb]);
    let admitted = 0;
    for (const [type, id, verb] of cases) {
      const selector = (await authorizationRepository.selectorCoveredIds(actor, type, [id], verb)).has(id);
      const sources = await capSources(pool, a, type, id, verb);
      expect({ type, id, verb, agree: selector === sources.length > 0 }).toEqual({ type, id, verb, agree: true });
      if (selector) admitted += 1;
    }
    // Not vacuous: both answers occur in the matrix.
    expect(admitted).toBeGreaterThan(8);
    expect(admitted).toBeLessThan(cases.length - 8);
  });
});

// ═════════════════════ (6) Q7: an exact source for a Project's read and write ═════════════════════

/** A plain Task inside `projectId`: not restricted, private, so only an authority arm reaches it. */
async function taskIn(projectId: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO tasks (title, status, visibility, project_id, creator_principal_id)
     VALUES ($1, 'todo', 'private', $2, $3) RETURNING id`, [`c2sa task ${tag()}`, projectId, ROOT.principalId])).rows[0].id);
}

const opens = async (who: Caller, routePath: string): Promise<number> => (await call(who, 'GET', routePath)).status;

/**
 * Polls (to a bound, never a fixed sleep) until another backend of this
 * database waits on a row lock; answers false if `settled()` turns true first
 * or the bound passes.
 */
async function waitsOnALock(settled: () => boolean): Promise<boolean> {
  const bound = Date.now() + 60_000;
  while (Date.now() < bound) {
    if (settled()) return false;
    const waiting = await pool.query(
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND state = 'active' AND wait_event_type = 'Lock'`);
    if (waiting.rows.length > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

describe('(6) Q7 - a Project read or write share stands on an exact live grant, and its horizon is that grant', () => {
  it('Q7: a project held only through an Access-profile rule or a typed wildcard grant is not shared for read or write (content_cap_exact); the steward reaches no Task of it, and after the refusal neither does a member', async () => {
    const viaRule = await team('q7-rule');
    const ruleProject = await project('q7-rule');
    await profileOn(viaRule.owner.principalId, 'project', 'exact', [ruleProject], ['read', 'write', 'use']);
    const viaExcept = await team('q7-except');
    const exceptProject = await project('q7-except');
    await profileOn(viaExcept.owner.principalId, 'project', 'all-except', [ABSENT_ID], ['read', 'write']);
    const viaWildcard = await team('q7-wildcard');
    const wildcardProject = await project('q7-wildcard');
    await grantTo('principal', viaWildcard.owner.principalId, 'project', null, 'read');
    await grantTo('principal', viaWildcard.owner.principalId, 'project', null, 'write');
    for (const [t, P] of [[viaRule, ruleProject], [viaExcept, exceptProject], [viaWildcard, wildcardProject]] as Array<[Team, string]>) {
      const T = await taskIn(P);
      // The steward holds the Project, and no Task of it: the exact-only arm reads no rule and no wildcard.
      expect({ P, project: await opens(t.owner, `/projects/${P}`), task: await opens(t.owner, `/tasks/${T}`) })
        .toEqual({ P, project: 200, task: 404 });
      const { token, tokenId } = await stepUp(t.owner.principalId, GRANT_ACT, t.G);
      for (const verb of ['read', 'write']) {
        await expectRefused(await share(t.owner, t.G, { resourceType: 'project', resourceId: P, verb, stepUpToken: token }),
          403, 'STEWARD_GRANT_CONTENT_CAP', t.G, 0, tokenId, 'content_cap_exact');
      }
      expect({ P, project: await opens(t.member, `/projects/${P}`), task: await opens(t.member, `/tasks/${T}`) })
        .toEqual({ P, project: 404, task: 404 });
    }
    // The rule is the exact-only arm's, not every Project verb: `use` reaches no Task, so the rule still backs it.
    const used = await share(viaRule.owner, viaRule.G, { resourceType: 'project', resourceId: ruleProject, verb: 'use',
      stepUpToken: (await stepUp(viaRule.owner.principalId, GRANT_ACT, viaRule.G)).token });
    expect({ status: used.status, verb: used.json?.grant?.verb }).toEqual({ status: 201, verb: 'use' });
  });

  it('Q7: an exact live grant admits the share, its own or through a Group the steward belongs to; a member then reaches the Task as the steward does, and an exact read source confers no write', async () => {
    const { G, owner, member } = await team('q7-exact');
    const P = await project('q7-exact');
    const T = await taskIn(P);
    await profileOn(owner.principalId, 'project', 'exact', [P], ['read', 'write']);
    await grantTo('principal', owner.principalId, 'project', P, 'read');
    expect(await opens(owner, `/tasks/${T}`)).toBe(200);
    const read = await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read',
      stepUpToken: (await stepUp(owner.principalId, GRANT_ACT, G)).token });
    expect(read.status).toBe(201);
    expect(await opens(member, `/tasks/${T}`)).toBe(200);
    // The rule grants write, and the request path admits it on the Project, yet only an exact WRITE grant backs a write share.
    const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
    await expectRefused(await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'write', stepUpToken: token }),
      403, 'STEWARD_GRANT_CONTENT_CAP', G, 1, tokenId, 'content_cap_exact');
    // Through a Group H the steward belongs to: H's exact write grant backs the share, and its expiry is the horizon.
    const H = await group('q7-exact-h');
    await join(H, owner.principalId);
    const P2 = await project('q7-exact-h');
    const T2 = await taskIn(P2);
    const until = new Date(Date.now() + 4 * 3600_000);
    await grantTo('group', H, 'project', P2, 'write', until.toISOString());
    const open = await share(owner, G, { resourceType: 'project', resourceId: P2, verb: 'write', stepUpToken: token });
    await expectRefused(open, 422, 'STEWARD_GRANT_BEYOND_HORIZON', G, 1, tokenId, 'horizon');
    expect(open.json.details).toMatchObject({ horizon: until.toISOString() });
    const inside = await share(owner, G, { resourceType: 'project', resourceId: P2, verb: 'write', stepUpToken: token,
      expiresAt: new Date(until.getTime() - 3600_000).toISOString() });
    expect(inside.status).toBe(201);
    expect(await opens(member, `/tasks/${T2}`)).toBe(200);
  });

  it('Q7: the horizon of a project read share is the exact grant alone: beside an unexpiring rule and a typed wildcard, no expiry and T + 1 h are STEWARD_GRANT_BEYOND_HORIZON naming T, and T - 1 h is admitted', async () => {
    const { G, owner } = await team('q7-horizon');
    const P = await project('q7-horizon');
    const T = new Date(Date.now() + 3 * 3600_000);
    await grantTo('principal', owner.principalId, 'project', P, 'read', T.toISOString());
    await profileOn(owner.principalId, 'project', 'exact', [P], ['read']);
    await grantTo('principal', owner.principalId, 'project', null, 'read');
    const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
    const none = await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token });
    await expectRefused(none, 422, 'STEWARD_GRANT_BEYOND_HORIZON', G, 0, tokenId, 'horizon');
    expect(none.json.details).toMatchObject({ horizon: T.toISOString() });
    await expectRefused(await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token,
      expiresAt: new Date(T.getTime() + 3600_000).toISOString() }), 422, 'STEWARD_GRANT_BEYOND_HORIZON', G, 0, tokenId, 'horizon');
    const inside = new Date(T.getTime() - 3600_000).toISOString();
    const answer = await share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token, expiresAt: inside });
    expect(answer.status).toBe(201);
    expect(await auditFor('grant.create', answer.json.grant.id)).toMatchObject({ horizon: T.toISOString() });
  });

  it('Q7: an expired exact grant beside a live rule or a typed wildcard is no exact source (content_cap_exact)', async () => {
    const { G, owner, manager } = await team('q7-expired');
    const P = await project('q7-expired');
    const past = new Date(Date.now() - 60_000).toISOString();
    await grantTo('principal', owner.principalId, 'project', P, 'read', past);
    await profileOn(owner.principalId, 'project', 'exact', [P], ['read']);
    await grantTo('principal', manager.principalId, 'project', P, 'write', past);
    await grantTo('principal', manager.principalId, 'project', null, 'write');
    for (const [who, verb] of [[owner, 'read'], [manager, 'write']] as Array<[Caller, string]>) {
      const { token, tokenId } = await stepUp(who.principalId, GRANT_ACT, G);
      await expectRefused(await share(who, G, { resourceType: 'project', resourceId: P, verb, stepUpToken: token }),
        403, 'STEWARD_GRANT_CONTENT_CAP', G, 0, tokenId, 'content_cap_exact');
    }
  });

  it('Q7: an exact source revoked while the share runs: the share waits on it, then refuses (content_cap_exact), for the grant row and for the membership that carried it', async () => {
    for (const via of ['grant', 'membership'] as const) {
      const { G, owner } = await team(`q7-race-${via}`);
      const P = await project(`q7-race-${via}`);
      await profileOn(owner.principalId, 'project', 'exact', [P], ['read']);
      const H = await group(`q7-race-${via}-h`);
      await join(H, owner.principalId);
      const source = via === 'grant'
        ? await grantTo('principal', owner.principalId, 'project', P, 'read')
        : await grantTo('group', H, 'project', P, 'read');
      const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        if (via === 'grant') await other.query('DELETE FROM grants WHERE id = $1', [source]);
        else await other.query('DELETE FROM group_members WHERE group_id = $1 AND account_principal_id = $2', [H, owner.principalId]);
        let settled = false;
        const pending = share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token })
          .then((answer) => { settled = true; return answer; });
        const waited = await waitsOnALock(() => settled);
        await other.query('COMMIT');
        const answer = await pending;
        expect({ via, waited }).toEqual({ via, waited: true });
        await expectRefused(answer, 403, 'STEWARD_GRANT_CONTENT_CAP', G, 0, tokenId, 'content_cap_exact');
      } finally {
        await other.query('ROLLBACK').catch(() => undefined);
        other.release();
      }
    }
  });

  /**
   * An in-place edit of the exact source (the shape PATCH /grants/:id writes:
   * verb, expires_at, resource_id) commits while the share waits on the source's
   * lock. The share must judge the row as it now stands: refused, nothing
   * written, and no member reaches the Project's Task.
   */
  async function editedMidShare(label: string, verb: 'read' | 'write', sourceVerb: string,
    edit: (grantId: string, other: any) => Promise<void>): Promise<{ member: Caller; P: string; T: string }> {
    const { G, owner, member } = await team(`q7-edit-${label}`);
    const P = await project(`q7-edit-${label}`);
    const T = await taskIn(P);
    await profileOn(owner.principalId, 'project', 'exact', [P], ['read', 'write']);
    const source = await grantTo('principal', owner.principalId, 'project', P, sourceVerb);
    const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await edit(source, other);
      let settled = false;
      const pending = share(owner, G, { resourceType: 'project', resourceId: P, verb, stepUpToken: token })
        .then((answer) => { settled = true; return answer; });
      const waited = await waitsOnALock(() => settled);
      await other.query('COMMIT');
      const answer = await pending;
      expect({ label, waited }).toEqual({ label, waited: true });
      await expectRefused(answer, 403, 'STEWARD_GRANT_CONTENT_CAP', G, 0, tokenId, 'content_cap_exact');
      expect(await opens(member, `/tasks/${T}`)).toBe(404);
      return { member, P, T };
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      other.release();
    }
  }

  it('Q7: an exact write source edited down to read while a write share waits on it: the share refuses (content_cap_exact) and no member reaches the Task', async () => {
    await editedMidShare('verb', 'write', 'write', async (grantId, other) => {
      await other.query(`UPDATE grants SET verb = 'read' WHERE id = $1`, [grantId]);
    });
  });

  it('Q7: an exact source edited to the typed wildcard while the share waits on it: the share refuses (content_cap_exact) and no member reaches the Task', async () => {
    await editedMidShare('wildcard', 'read', 'read', async (grantId, other) => {
      await other.query('UPDATE grants SET resource_id = NULL WHERE id = $1', [grantId]);
    });
  });

  it('Q7: an exact source moved to another project while the share waits on it: the share refuses (content_cap_exact) and no member reaches the Task', async () => {
    const elsewhere = await project('q7-edit-elsewhere');
    await editedMidShare('moved', 'read', 'read', async (grantId, other) => {
      await other.query('UPDATE grants SET resource_id = $2::uuid WHERE id = $1', [grantId, elsewhere]);
    });
  });

  it('Q7: an exact source whose expiry is moved into the past while the share waits on it: the share refuses (content_cap_exact) and no member reaches the Task', async () => {
    await editedMidShare('expired', 'read', 'read', async (grantId, other) => {
      await other.query(`UPDATE grants SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [grantId]);
    });
  });

  it('Q7: an exact source that appears while the share waits is not held by the act, so it backs nothing: refused (content_cap_exact)', async () => {
    const { G, owner } = await team('q7-unheld');
    const P = await project('q7-unheld');
    await profileOn(owner.principalId, 'project', 'exact', [P], ['read']);
    const held = await grantTo('principal', owner.principalId, 'project', P, 'read');
    const G2 = await group('q7-unheld-h');
    await join(G2, owner.principalId);
    const elsewhere = await project('q7-unheld-elsewhere');
    const { token, tokenId } = await stepUp(owner.principalId, GRANT_ACT, G);
    const other = await pool.connect();
    try {
      // The held row stays (the act still holds it) but stops naming this project.
      await other.query('BEGIN');
      await other.query('UPDATE grants SET resource_id = $2::uuid WHERE id = $1', [held, elsewhere]);
      let settled = false;
      const pending = share(owner, G, { resourceType: 'project', resourceId: P, verb: 'read', stepUpToken: token })
        .then((answer) => { settled = true; return answer; });
      const waited = await waitsOnALock(() => settled);
      // A new exact source, committed while the share waits: the act holds no lock on it.
      await grantTo('group', G2, 'project', P, 'read');
      await other.query('COMMIT');
      const answer = await pending;
      expect({ waited }).toEqual({ waited: true });
      await expectRefused(answer, 403, 'STEWARD_GRANT_CONTENT_CAP', G, 0, tokenId, 'content_cap_exact');
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      other.release();
    }
  });

  it('Q7: an exact source handed over to a task-bounded role while the share waits on it (the task-terminal access-request handover) backs no share: refused (content_cap_exact), and no member reaches the project or its Task once that task ends', async () => {
    // The handover's two writes, in its order: the grant row first (approval_id, provenance), then its role link.
    let roleTask = '';
    const { member, P, T } = await editedMidShare('handover', 'read', 'read', async (grantId, other) => {
      const row = await pool.query('SELECT resource_id, grantee_id FROM grants WHERE id = $1', [grantId]);
      roleTask = await taskIn(String(row.rows[0].resource_id));
      const holder = String(row.rows[0].grantee_id);
      await pool.query(
        `INSERT INTO access_vehicle_links (task_id, assignee_principal_id, landed_on_principal_id, vehicle_kind, role,
           target_kind, target_id, created_by_vehicle)
         VALUES ($1, $2, $2, 'role', 'implementer', 'grant', $3, FALSE)`, [roleTask, holder, grantId]);
      await other.query(`UPDATE grants SET approval_id = NULL, provenance = 'assignment:grant' WHERE id = $1`, [grantId]);
      await other.query(`UPDATE access_vehicle_links SET created_by_vehicle = TRUE WHERE target_kind = 'grant' AND target_id = $1`, [grantId]);
    });
    await pool.query(`UPDATE tasks SET status = 'completed' WHERE id = $1`, [roleTask]);
    expect({ project: await opens(member, `/projects/${P}`), task: await opens(member, `/tasks/${T}`) })
      .toEqual({ project: 404, task: 404 });
  });
});

// ═════════════════════ (U) locks ═════════════════════

describe('(U) the standing holds its locks', () => {
  it("the steward's member row is held: removeMember waits until the act's checks commit", async () => {
    const { G, owner } = await team('u-lock');
    const client = await pool.connect();
    const other = await pool.connect();
    try {
      await client.query('BEGIN');
      const standing = await stewardGrantService.requireStewardStanding(client, G,
        { authMethod: 'session', principalId: owner.principalId, chainLength: 1 }, 'drill').catch((e: unknown) => e);
      expect(standing).toMatchObject({ principalId: owner.principalId, role: 'owner' });
      await other.query('BEGIN');
      await other.query(`SET LOCAL lock_timeout = '500ms'`);
      await expect(other.query('DELETE FROM group_members WHERE group_id = $1 AND account_principal_id = $2', [G, owner.principalId]))
        .rejects.toThrow(/lock timeout/);
      await other.query('ROLLBACK');
      await client.query('COMMIT');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await other.query('ROLLBACK').catch(() => undefined);
      client.release();
      other.release();
    }
  });
});
