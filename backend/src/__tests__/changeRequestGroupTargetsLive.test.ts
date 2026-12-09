/**
 * Universal change requests, train T3 slice S7 (design ratified by owner ruling
 * E325, sections 3, 4.1, 5.1, 5.2, 5.3, 5.4, 5.5, 7.4 and 12 Q3, Q13, Q14, Q26;
 * card a09cc8e7): the Group-plane targets group.member, group.steward,
 * group.lifecycle, group.ownership_status and profile.assignment, through the
 * production router, on a REAL PostgreSQL. Every apply is read back from the
 * row it wrote and from its own audit row.
 *
 * DESTRUCTIVE: writes principals, groups, members, stewards, profiles,
 * approvals, step-up tokens and audit rows. It refuses any deployment database
 * and any non-local host, and FAILS, never skips, without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import { identityProviderSwap } from './support/identityProviderSwap';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: Group-plane change requests are measured on stored rows, so this suite never skips. '
    + 'Load database/init.sql into a disposable database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The Group-plane change-request suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_APPROVAL_QUOTA_PENDING: '1000', RELAYHALL_APPROVAL_QUOTA_DAILY: '1000',
});

const express = require('express');
const jwt = require('jsonwebtoken');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { principalService } = require('../services/PrincipalService');
const { accessProfileService } = require('../services/AccessProfileService');
const { groupService } = require('../services/GroupService');
const { groupStewardService } = require('../services/GroupStewardService');
const { changeRevertService } = require('../services/ChangeRevertService');
const { insertGroupRow } = require('./support/groupRows');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(240_000);

const REASON = 'Change-request drill: the run needs this Group-plane change to finish its handover.';
const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number): string => new Date(Date.now() + days * DAY).toISOString();
const tag = (): string => crypto.randomBytes(5).toString('hex');
const parseJson = (value: unknown): any => (typeof value === 'string' ? JSON.parse(value) : value);
const SYSTEM = { handle: 'system', principalId: null, authMethod: 'system' };
/** A decided change never changes (design section 2.3 f), so a date revert is measured by waiting for a near date. */
const soon = (): string => new Date(Date.now() + 4000).toISOString();
/** The sweep compares a date with the database clock, so the wait reads that clock; the margin outlasts a host clock step just after it. */
const waitPast = async (instant: string): Promise<void> => {
  for (let attempt = 0; attempt < 800; attempt += 1) {
    const row = await pool.query(`SELECT clock_timestamp() >= $1::timestamptz + interval '250 milliseconds' AS past`, [instant]);
    if (row.rows[0].past === true) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`the database clock never passed ${instant}`);
};

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Caller { label: string; principalId: string; headers: Record<string, string> }
interface Bearer extends Caller { credentialId: string }
interface Answer { status: number; json: any }

async function call(who: Caller, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method, headers: { 'Content-Type': 'application/json', ...who.headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json };
}

async function makeAccount(role: string, label: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`ucr-s7-${label}-${tag()}`, role]);
  return String(result.rows[0].id);
}

async function person(label: string, role: string): Promise<Caller> {
  const principalId = await makeAccount(role, label);
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function breakGlass(): Promise<Caller> {
  const handle = `ucr-s7-glass-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'orchestrator') RETURNING id`, [handle])).rows[0].id);
  return { label: 'break-glass', principalId,
    headers: { Authorization: `Bearer ${jwt.sign({ v: 2, sub: principalId, handle, kind: 'human' }, process.env.JWT_SECRET, { expiresIn: '10m' })}` } };
}

async function connectorOf(accountId: string, scopes: string[]): Promise<Bearer> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'change-request drill connector', $3::jsonb) RETURNING id`,
    [`ucr-s7-connector-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const id = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: id, scopes, label: `ucr-s7-${tag()}`, transport: 'any' });
  return { label: 'connector', principalId: id, credentialId: String(issued.credentialId), headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function refusedCode(who: Caller, body: Record<string, unknown>): Promise<[number, string]> {
  const answered = await call(who, 'POST', '/approvals/requests', { reason: REASON, ...body });
  return [answered.status, answered.status === 202 ? 'FILED' : String(answered.json?.code)];
}

async function fileOk(who: Caller, body: Record<string, unknown>): Promise<string> {
  const answered = await call(who, 'POST', '/approvals/requests', { reason: REASON, ...body });
  expect([answered.status, answered.status === 202 ? null : answered.json?.code]).toEqual([202, null]);
  return String(answered.json.approval.id);
}

async function decide(decider: Caller, id: string, decision: 'approve' | 'deny' = 'approve', body: Record<string, unknown> = {}): Promise<Answer & { tokenId: string }> {
  const stepUp = await stepUpService.mint(decider.principalId, 'approval.decide', id, 'password');
  const answered = await call(decider, 'POST', `/approvals/${id}/${decision}`, { stepUpToken: stepUp.token, ...body });
  return { ...answered, tokenId: stepUp.tokenId };
}

const approvalRow = async (id: string): Promise<any> => (await pool.query('SELECT * FROM approvals WHERE id = $1', [id])).rows[0];
const tokenConsumed = async (tokenId: string): Promise<boolean> => (await pool.query('SELECT consumed_at FROM step_up_tokens WHERE id = $1', [tokenId])).rows[0]?.consumed_at != null;
const auditRows = async (action: string, resourceId: string): Promise<any[]> => (await pool.query(
  `SELECT * FROM audit_events WHERE action = $1 AND resource_id = $2 AND outcome = 'success' ORDER BY occurred_at, id`, [action, resourceId]))
  .rows.map((row: any) => ({ ...row, metadata: parseJson(row.metadata) }));
const memberRow = async (group: string, account: string): Promise<any> => (await pool.query(
  'SELECT * FROM group_members WHERE group_id = $1 AND account_principal_id = $2', [group, account])).rows[0] ?? null;
const stewardRow = async (group: string, account: string): Promise<any> => (await pool.query(
  'SELECT * FROM group_stewards WHERE group_id = $1 AND account_principal_id = $2', [group, account])).rows[0] ?? null;

async function hubItem(who: Caller, id: string): Promise<any> {
  const answer = await call(who, 'GET', '/approvals?view=hub&status=all');
  expect(answer.status).toBe(200);
  return answer.json.approvals.find((item: any) => String(item.id) === id) ?? null;
}

async function mcpCall(who: Bearer, name: string, args: Record<string, unknown>): Promise<Answer> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: who.headers.Authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json };
}
const mcpFailed = (answer: Answer): boolean => Boolean(answer.json?.result?.isError) || Boolean(answer.json?.error);
const mcpJson = (answer: Answer): any => JSON.parse(String(answer.json?.result?.content?.[0]?.text ?? ''));

const makeGroup = async (): Promise<string> => String(await insertGroupRow(pool, { name: `ucr-s7-group-${tag()}` }));
const addMember = async (group: string, account: string, source = 'local'): Promise<void> => {
  await pool.query('INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, $3)', [group, account, source]);
};
const addSteward = async (group: string, account: string, role: string): Promise<void> => {
  await pool.query('INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, $3)', [group, account, role]);
};
const makeProvider = async (): Promise<string> => {
  await providerSwap.disableActive();
  const provider = String((await pool.query(
    `INSERT INTO identity_providers (name, status, issuer, discovery_url, client_id, subject_immutable, group_binding_mode, groups_claim)
     VALUES ($1, 'active', $2, $3, 'ucr-s7', TRUE, 'claim', 'groups') RETURNING id`,
    [`s7 ${tag()}`, `https://issuer.invalid/${tag()}`, `https://issuer.invalid/${tag()}/.well-known/openid-configuration`])).rows[0].id);
  providerSwap.own(provider);
  return provider;
};
/** A Group with a LIVE owner and a LIVE second owner, both members. */
async function ownedGroup(): Promise<{ group: string; owner: Caller; owner2: Caller }> {
  const group = await makeGroup();
  const owner = await person('owner', 'user');
  const owner2 = await person('owner2', 'user');
  for (const who of [owner, owner2]) {
    await addMember(group, who.principalId);
    await addSteward(group, who.principalId, 'owner');
  }
  return { group, owner, owner2 };
}
async function publishedProfile(project: string): Promise<string> {
  const profile = await accessProfileService.create({ name: `ucr-s7-profile-${tag()}` }, SYSTEM);
  const version = await accessProfileService.createVersion(profile.id,
    [{ resourceType: 'project', selectorForm: 'exact', selectorIds: [project], verbs: ['read'] }], SYSTEM);
  await accessProfileService.publish(profile.id, version.id, SYSTEM);
  return String(profile.id);
}

let ROOT: Caller;
let ROOT2: Caller;
let OPERATOR: Caller;
let OPERATOR2: Caller;
let STRANGER: Caller;
let PROJECT: string;

const providerSwap = identityProviderSwap({ query: (text, params) => pool.query(text, params) });

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ROOT = await person('root', 'admin');
  ROOT2 = await person('root2', 'admin');
  OPERATOR = await person('operator', 'operator');
  OPERATOR2 = await person('operator2', 'operator');
  STRANGER = await person('stranger', 'user');
  const created = await call(ROOT, 'POST', '/projects', { name: `UCR S7 ${tag()}` });
  expect(created.status).toBe(201);
  PROJECT = String(created.json.project.id);
});

afterAll(async () => {
  await providerSwap.restore().catch(() => undefined);
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('(V) the vocabulary', () => {
  it('V1: the live CHECK admits exactly the types of CHANGE_TARGET_TYPES, the five Group-plane ones among them: S7 widens nothing', async () => {
    const def = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approvals_target_type_check'`)).rows[0].def);
    const { CHANGE_TARGET_TYPES } = require('../utils/changeTargets');
    // Both sides are read, neither is counted by hand: the constant under test
    // and the literals of the live CHECK must be the same set, each without
    // repeats, so a type added to one side only is red here.
    const declared = [...(CHANGE_TARGET_TYPES as string[])].sort();
    const admitted = [...def.matchAll(/'([^']+)'/g)].map((match) => match[1]).sort();
    expect(admitted.length).toBeGreaterThan(0);
    expect(new Set(declared).size).toBe(declared.length);
    expect(new Set(admitted).size).toBe(admitted.length);
    expect(admitted).toEqual(declared);
    for (const type of ['group.member', 'group.steward', 'group.lifecycle', 'group.ownership_status', 'profile.assignment']) {
      expect(declared).toContain(type);
    }
  });
});

describe('(M) group.member', () => {
  it('M1: an operator files an add, a root session alone decides it, and the row and its audit carry the decision', async () => {
    const group = await makeGroup();
    const account = await person('m1', 'user');
    const id = await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: account.principalId } });
    const filed = await approvalRow(id);
    expect([filed.target_type, String(filed.target_id), filed.grantee_principal_id, parseJson(filed.change_spec).before.memberSource,
      (filed.scope_group_ids as string[]).map(String)]).toEqual(['group.member', group, null, null, [group]]);
    expect(await memberRow(group, account.principalId)).toBeNull();
    const operator = await decide(OPERATOR2, id);
    expect([operator.status, operator.json?.code, await tokenConsumed(operator.tokenId)]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR', false]);
    const approved = await decide(ROOT, id);
    expect([approved.status, await tokenConsumed(approved.tokenId)]).toEqual([200, true]);
    const row = await memberRow(group, account.principalId);
    expect([row.source, String(row.added_by_principal_id)]).toEqual(['local', ROOT.principalId]);
    const decided = await approvalRow(id);
    expect([decided.decider_standing, decided.applied_at !== null, decided.revert_at !== null]).toEqual(['root', true, true]);
    const audit = (await auditRows('group.member_add', group)).pop();
    expect(audit.metadata).toMatchObject({ approvalId: id, kind: 'change', targetType: 'group.member', deciderStanding: 'root', accountPrincipalId: account.principalId });
  });

  it('M2: a live owner and a live manager file on their own Group; a non-steward, an inert steward and another Group are refused by name', async () => {
    const { group, owner, owner2 } = await ownedGroup();
    const manager = await person('m2-manager', 'user');
    await addMember(group, manager.principalId);
    await addSteward(group, manager.principalId, 'manager');
    const a = await person('m2-a', 'user');
    const b = await person('m2-b', 'user');
    const byOwner = await fileOk(owner, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: a.principalId } });
    await fileOk(manager, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: b.principalId } });
    expect(await refusedCode(STRANGER, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: b.principalId } }))
      .toEqual([403, 'REQUEST_STANDING_NONE']);
    const inert = await person('m2-inert', 'user');
    await addSteward(group, inert.principalId, 'owner');
    expect(await refusedCode(inert, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: b.principalId } }))
      .toEqual([403, 'REQUEST_STANDING_NONE']);
    const otherGroup = await makeGroup();
    expect(await refusedCode(owner, { targetType: 'group.member', targetId: otherGroup, change: { action: 'add', accountPrincipalId: b.principalId } }))
      .toEqual([403, 'REQUEST_STANDING_NONE']);
    // The scoped hub (section 5.6): the Group's other owner sees it and cannot decide it; a stranger never sees it.
    const seen = await hubItem(owner2, byOwner);
    expect([seen?.decidable, seen?.decisionRefusal?.code]).toEqual([false, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    expect(await hubItem(STRANGER, byOwner)).toBeNull();
    const refused = await decide(owner2, byOwner);
    expect([refused.status, refused.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
  });

  it('M3: a directory row is refused at filing; a local row on a bound Group is the shown exception and the directory rule stands', async () => {
    const provider = await makeProvider();
    const group = String(await insertGroupRow(pool, { name: `ucr-s7-bound-${tag()}`, identityProviderId: provider, externalGroupRef: `ref-${tag()}` }));
    const directory = await person('m3-dir', 'user');
    await addMember(group, directory.principalId, 'directory');
    expect(await refusedCode(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'remove', accountPrincipalId: directory.principalId } }))
      .toEqual([409, 'DIRECTORY_MEMBERSHIP_MANAGED']);
    expect(await refusedCode(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: directory.principalId } }))
      .toEqual([409, 'ALREADY_HELD']);
    const local = await person('m3-local', 'user');
    const id = await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: local.principalId } });
    expect(parseJson((await approvalRow(id)).change_spec).before.directoryBound).toBe(true);
    expect((await decide(ROOT, id)).status).toBe(200);
    expect((await memberRow(group, local.principalId)).source).toBe('local');
    // Only local rows come out through a request; a removal has nothing to end.
    const removal = await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'remove', accountPrincipalId: local.principalId } });
    expect(parseJson((await approvalRow(removal)).requested_lifetime).choice).toBe('keep');
    expect((await decide(ROOT, removal)).status).toBe(200);
    const after = await approvalRow(removal);
    expect([await memberRow(group, local.principalId), after.revert_at]).toEqual([null, null]);
    expect((await auditRows('group.member_remove', group)).pop().metadata).toMatchObject({ approvalId: removal, targetType: 'group.member' });
  });

  it('M4: what a decider could never approve refuses at filing: an agent, a Connector, a disabled Account, a legacy one, a held row, an absent one', async () => {
    const group = await makeGroup();
    const connector = await connectorOf(STRANGER.principalId, ['tasks:read']);
    const disabled = await person('m4-disabled', 'user');
    await pool.query("UPDATE principals SET status = 'disabled' WHERE id = $1", [disabled.principalId]);
    const legacy = await person('m4-legacy', 'user');
    await pool.query('UPDATE principals SET legacy_identity = TRUE WHERE id = $1', [legacy.principalId]);
    const held = await person('m4-held', 'user');
    await addMember(group, held.principalId);
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ action: 'add', accountPrincipalId: connector.principalId }, 422, 'MEMBER_NOT_ACCOUNT'],
      [{ action: 'add', accountPrincipalId: group }, 422, 'MEMBER_NOT_ACCOUNT'],
      [{ action: 'add', accountPrincipalId: disabled.principalId }, 409, 'GRANTEE_DISABLED'],
      [{ action: 'add', accountPrincipalId: legacy.principalId }, 409, 'LEGACY_FROZEN'],
      [{ action: 'add', accountPrincipalId: held.principalId }, 409, 'ALREADY_HELD'],
      [{ action: 'remove', accountPrincipalId: STRANGER.principalId }, 404, 'MEMBER_NOT_FOUND'],
      [{ action: 'add', accountPrincipalId: crypto.randomUUID() }, 404, 'TARGET_NOT_FOUND'],
      [{ action: 'add' }, 422, 'ACCOUNT_REQUIRED'],
      [{ action: 'sideways', accountPrincipalId: held.principalId }, 422, 'ACTION_REQUIRED'],
      [{ action: 'add', accountPrincipalId: STRANGER.principalId, source: 'directory' }, 422, 'INVALID_ACCESS_REQUEST'],
    ];
    for (const [change, status, code] of cases) {
      expect([JSON.stringify(change), ...(await refusedCode(OPERATOR, { targetType: 'group.member', targetId: group, change }))]).toEqual([JSON.stringify(change), status, code]);
    }
    expect(await refusedCode(OPERATOR, { targetType: 'group.member', targetId: crypto.randomUUID(), change: { action: 'add', accountPrincipalId: held.principalId } }))
      .toEqual([404, 'TARGET_NOT_FOUND']);
    expect(await refusedCode(OPERATOR, { targetType: 'group.member', targetId: group, granteePrincipalId: STRANGER.principalId,
      change: { action: 'add', accountPrincipalId: STRANGER.principalId } })).toEqual([422, 'GRANTEE_NOT_ADMISSIBLE']);
    // One pending request per member, per filer; another member is another request.
    const first = await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: STRANGER.principalId } });
    const again = await call(OPERATOR, 'POST', '/approvals/requests', { reason: REASON, targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: STRANGER.principalId } });
    expect([again.status, again.json?.code, again.json?.approvalId]).toEqual([409, 'CHANGE_PENDING', first]);
    await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: OPERATOR2.principalId } });
  });

  it('M5: section 5.5 (d): the break-glass root named as the member is refused; a stored root session decides and is stamped', async () => {
    const group = await makeGroup();
    const glass = await breakGlass();
    const id = await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: glass.principalId } });
    const refused = await decide(glass, id);
    expect([refused.status, refused.json?.code, refused.json?.cases, await tokenConsumed(refused.tokenId)]).toEqual([403, 'SELF_DECISION_REFUSED', ['d'], false]);
    expect(await memberRow(group, glass.principalId)).toBeNull();
    const rootMember = await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: ROOT2.principalId } });
    expect((await decide(ROOT2, rootMember)).status).toBe(200);
    const events = (await pool.query(`SELECT metadata FROM approval_events WHERE approval_id = $1 AND action = 'approval.approved'`, [rootMember])).rows;
    expect(parseJson(events[0].metadata)).toMatchObject({ selfApproved: true, selfCases: ['d'] });
  });

  it('M6: section 6: a membership that moved after filing lapses the request and applies nothing', async () => {
    const group = await makeGroup();
    const account = await person('m6', 'user');
    const id = await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: account.principalId } });
    await addMember(group, account.principalId);
    const stale = await decide(ROOT, id);
    expect([stale.status, stale.json?.code]).toEqual([409, 'EDIT_STALE']);
    expect((await approvalRow(id)).status).toBe('lapsed');
  });

  it('M7: section 6: a Group bound to a directory after filing lapses the request EDIT_STALE', async () => {
    const provider = await makeProvider();
    const group = await makeGroup();
    const account = await person('m7', 'user');
    const id = await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: account.principalId } });
    await pool.query('UPDATE groups SET identity_provider_id = $2, external_group_ref = $3 WHERE id = $1', [group, provider, `ref-${tag()}`]);
    const stale = await decide(ROOT, id);
    expect([stale.status, stale.json?.code, (await approvalRow(id)).status]).toEqual([409, 'EDIT_STALE', 'lapsed']);
    expect(await memberRow(group, account.principalId)).toBeNull();
  });
});

describe('(S) group.steward', () => {
  it('S1: gate (iii): a live owner files a manager appointment, ANOTHER live owner decides it with the one step-up, through the owner predicate', async () => {
    const { group, owner, owner2 } = await ownedGroup();
    const appointee = await person('s1', 'user');
    await addMember(group, appointee.principalId);
    const id = await fileOk(owner, { targetType: 'group.steward', targetId: group, change: { action: 'appoint', accountPrincipalId: appointee.principalId, role: 'manager' } });
    const self = await decide(owner, id);
    expect([self.status, self.json?.code, self.json?.cases]).toEqual([403, 'SELF_DECISION_REFUSED', ['a']]);
    expect((await hubItem(owner2, id))?.decidable).toBe(true);
    const approved = await decide(owner2, id);
    expect([approved.status, await tokenConsumed(approved.tokenId)]).toEqual([200, true]);
    const row = await stewardRow(group, appointee.principalId);
    expect([row.role, String(row.appointed_by_principal_id)]).toEqual(['manager', owner2.principalId]);
    const decided = await approvalRow(id);
    expect([decided.decider_standing, parseJson(decided.applied_effect).live]).toEqual(['group-owner', true]);
    expect((await auditRows('group.steward_appoint', group)).pop().metadata).toMatchObject({
      approvalId: id, standing: 'group-owner', role: 'manager', stepUpTokenId: approved.tokenId, via: 'change-request', targetType: 'group.steward',
    });
    // ONE step-up: no token bound to the direct act was asked for or spent.
    expect((await pool.query(`SELECT 1 FROM step_up_tokens WHERE principal_id = $1 AND action = 'group.manager_appoint'`, [owner2.principalId])).rows).toEqual([]);
  });

  it('S2: gate (iii) holds at decide: an appointee who is no active member is refused by name for an owner, the token unspent; a root session appoints it inert', async () => {
    const { group, owner, owner2 } = await ownedGroup();
    const outsider = await person('s2', 'user');
    const id = await fileOk(owner, { targetType: 'group.steward', targetId: group, change: { action: 'appoint', accountPrincipalId: outsider.principalId, role: 'manager' } });
    const refused = await decide(owner2, id);
    expect([refused.status, refused.json?.code, await tokenConsumed(refused.tokenId)]).toEqual([422, 'MANAGER_NOT_A_GROUP_MEMBER', false]);
    expect([await stewardRow(group, outsider.principalId), (await approvalRow(id)).status]).toEqual([null, 'pending']);
    const approved = await decide(ROOT, id);
    expect([approved.status, (await approvalRow(id)).decider_standing]).toEqual([200, 'root']);
    expect((await stewardRow(group, outsider.principalId)).role).toBe('manager');
    expect(parseJson((await approvalRow(id)).applied_effect).live).toBe(false);
  });

  it('S3: section 5.1 (4): an owner row is filed by an administrator and decided by a root session alone; a Group owner neither files nor decides it', async () => {
    const { group, owner2 } = await ownedGroup();
    const appointee = await person('s3', 'user');
    await addMember(group, appointee.principalId);
    const id = await fileOk(OPERATOR, { targetType: 'group.steward', targetId: group, change: { action: 'appoint', accountPrincipalId: appointee.principalId, role: 'owner' } });
    const operator = await decide(OPERATOR2, id);
    expect([operator.status, operator.json?.code, await tokenConsumed(operator.tokenId)]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR', false]);
    const groupOwner = await decide(owner2, id);
    expect([groupOwner.status, groupOwner.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    const approved = await decide(ROOT, id);
    expect([approved.status, (await stewardRow(group, appointee.principalId)).role]).toEqual([200, 'owner']);
    expect((await auditRows('group.steward_appoint', group)).pop().metadata).toMatchObject({ approvalId: id, standing: 'root', role: 'owner' });
  });

  it('S3b: section 4.1 row 3: a Group owner does not file an owner row', async () => {
    const { group, owner } = await ownedGroup();
    const appointee = await person('s3b', 'user');
    await addMember(group, appointee.principalId);
    expect(await refusedCode(owner, { targetType: 'group.steward', targetId: group, change: { action: 'appoint', accountPrincipalId: appointee.principalId, role: 'owner' } }))
      .toEqual([403, 'REQUEST_STANDING_NONE']);
  });

  it('S4: section 5.1 (4): an administrator decides a manager row, as the fallback on every owner-tier target, and its standing is recorded', async () => {
    const { group } = await ownedGroup();
    const appointee = await person('s4', 'user');
    await addMember(group, appointee.principalId);
    const id = await fileOk(OPERATOR, { targetType: 'group.steward', targetId: group, change: { action: 'appoint', accountPrincipalId: appointee.principalId, role: 'manager' } });
    const approved = await decide(OPERATOR2, id);
    expect([approved.status, (await approvalRow(id)).decider_standing, (await stewardRow(group, appointee.principalId)).role]).toEqual([200, 'administrator', 'manager']);
    expect((await auditRows('group.steward_appoint', group)).pop().metadata).toMatchObject({ approvalId: id, standing: 'administrator' });
  });

  it('S5b: section 3: an owner row is never removed through a request', async () => {
    const { group, owner } = await ownedGroup();
    expect(await refusedCode(OPERATOR, { targetType: 'group.steward', targetId: group, change: { action: 'remove', accountPrincipalId: owner.principalId } }))
      .toEqual([403, 'STEWARD_OWNER_ROW_ROOT_ONLY']);
  });

  it('S5c: section 4.1 row 3: a manager does not file a Group role', async () => {
    const { group } = await ownedGroup();
    const manager = await person('s5c', 'user');
    await addMember(group, manager.principalId);
    await addSteward(group, manager.principalId, 'manager');
    expect(await refusedCode(manager, { targetType: 'group.steward', targetId: group, change: { action: 'remove', accountPrincipalId: manager.principalId } }))
      .toEqual([403, 'REQUEST_STANDING_NONE']);
  });

  it('S5: a manager row is removed through a request, decided by another owner; the named manager and another manager do not decide it', async () => {
    const { group, owner, owner2 } = await ownedGroup();
    const manager = await person('s5', 'user');
    await addMember(group, manager.principalId);
    await addSteward(group, manager.principalId, 'manager');
    const id = await fileOk(owner, { targetType: 'group.steward', targetId: group, change: { action: 'remove', accountPrincipalId: manager.principalId } });
    const self = await decide(manager, id);
    expect([self.status, self.json?.code, self.json?.cases]).toEqual([403, 'SELF_DECISION_REFUSED', ['d']]);
    const other = await person('s5-manager2', 'user');
    await addMember(group, other.principalId);
    await addSteward(group, other.principalId, 'manager');
    const byManager = await decide(other, id);
    expect([byManager.status, byManager.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    const approved = await decide(owner2, id);
    expect([approved.status, await stewardRow(group, manager.principalId)]).toEqual([200, null]);
    expect((await auditRows('group.steward_remove', group)).pop().metadata).toMatchObject({ approvalId: id, standing: 'group-owner', stepUpTokenId: approved.tokenId });
  });

  it('S6: section 5.5 (d): the appointee decides nothing about itself, even when it became an owner after filing', async () => {
    const { group } = await ownedGroup();
    const late = await person('s6', 'user');
    await addMember(group, late.principalId);
    const id = await fileOk(OPERATOR, { targetType: 'group.steward', targetId: group, change: { action: 'appoint', accountPrincipalId: late.principalId, role: 'manager' } });
    await addSteward(group, late.principalId, 'owner');
    const refused = await decide(late, id);
    expect([refused.status, refused.json?.code, refused.json?.cases]).toEqual([403, 'SELF_DECISION_REFUSED', ['d']]);
    expect((await stewardRow(group, late.principalId)).role).toBe('owner');
  });

  it('S8: section 6: a Group role that moved after filing lapses the request', async () => {
    const { group, owner } = await ownedGroup();
    const manager = await person('s8', 'user');
    await addMember(group, manager.principalId);
    await addSteward(group, manager.principalId, 'manager');
    const id = await fileOk(owner, { targetType: 'group.steward', targetId: group, change: { action: 'remove', accountPrincipalId: manager.principalId } });
    await pool.query('DELETE FROM group_stewards WHERE group_id = $1 AND account_principal_id = $2', [group, manager.principalId]);
    await addSteward(group, manager.principalId, 'owner');
    const stale = await decide(ROOT, id);
    expect([stale.status, stale.json?.code, (await approvalRow(id)).status]).toEqual([409, 'EDIT_STALE', 'lapsed']);
    expect((await stewardRow(group, manager.principalId)).role).toBe('owner');
  });

  it('S7: an ineligible holder and a held row refuse at filing', async () => {
    const { group, owner } = await ownedGroup();
    expect(await refusedCode(OPERATOR, { targetType: 'group.steward', targetId: group, change: { action: 'appoint', accountPrincipalId: OPERATOR2.principalId, role: 'manager' } }))
      .toEqual([422, 'STEWARD_INELIGIBLE']);
    expect(await refusedCode(OPERATOR, { targetType: 'group.steward', targetId: group, change: { action: 'appoint', accountPrincipalId: owner.principalId, role: 'manager' } }))
      .toEqual([409, 'ALREADY_HELD']);
    expect(await refusedCode(OPERATOR, { targetType: 'group.steward', targetId: group, change: { action: 'appoint', accountPrincipalId: STRANGER.principalId, role: 'chief' } }))
      .toEqual([422, 'ROLE_REQUIRED']);
    expect(await refusedCode(OPERATOR, { targetType: 'group.steward', targetId: group, change: { action: 'remove', accountPrincipalId: STRANGER.principalId } }))
      .toEqual([404, 'STEWARD_NOT_FOUND']);
  });

  it('S9: section 5.1 (4): root removes a manager row through removeAsRoot (managerOnly) with standing root', async () => {
    const { group } = await ownedGroup();
    const manager = await person('s9-manager', 'user');
    await addMember(group, manager.principalId);
    await addSteward(group, manager.principalId, 'manager');
    const id = await fileOk(OPERATOR, { targetType: 'group.steward', targetId: group, change: { action: 'remove', accountPrincipalId: manager.principalId } });
    const approved = await decide(ROOT, id);
    expect([approved.status, (await approvalRow(id)).decider_standing, await stewardRow(group, manager.principalId)]).toEqual([200, 'root', null]);
    expect((await auditRows('group.steward_remove', group)).pop().metadata).toMatchObject({ approvalId: id, standing: 'root' });
  });
});

describe('(L) group.lifecycle', () => {
  it('L1: an operator files a create, a root session alone decides it: the Group and its principal exist, created by the decider', async () => {
    const name = `ucr-s7-new-${tag()}`;
    const id = await fileOk(OPERATOR, { targetType: 'group.lifecycle', change: { action: 'create', name, description: 'Filed by a drill.' } });
    expect(String((await approvalRow(id)).target_id)).toBe(`group-name:${name}`);
    const operator = await decide(OPERATOR2, id);
    expect([operator.status, operator.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    expect((await decide(ROOT, id)).status).toBe(200);
    const group = (await pool.query('SELECT id, description, created_by_principal_id FROM groups WHERE name = $1', [name])).rows[0];
    expect([group.description, String(group.created_by_principal_id)]).toEqual(['Filed by a drill.', ROOT.principalId]);
    const principal = (await pool.query('SELECT kind, status FROM principals WHERE id = $1', [group.id])).rows[0];
    expect([principal.kind, principal.status]).toEqual(['group', 'active']);
    expect((await auditRows('group.create', String(group.id))).pop().metadata).toMatchObject({ approvalId: id, targetType: 'group.lifecycle' });
    expect(await refusedCode(OPERATOR, { targetType: 'group.lifecycle', change: { action: 'create', name } })).toEqual([409, 'GROUP_NAME_EXISTS']);
    expect(await refusedCode(STRANGER, { targetType: 'group.lifecycle', change: { action: 'create', name: `ucr-s7-${tag()}` } })).toEqual([403, 'REQUEST_STANDING_NONE']);
  });

  it('L2: section 12 Q14 (a): a live Group owner files the rename of its own Group; the principal follows it; a manager and a stranger are refused', async () => {
    const { group, owner } = await ownedGroup();
    const manager = await person('l2', 'user');
    await addMember(group, manager.principalId);
    await addSteward(group, manager.principalId, 'manager');
    const name = `ucr-s7-renamed-${tag()}`;
    expect(await refusedCode(manager, { targetType: 'group.lifecycle', targetId: group, change: { action: 'rename', name } })).toEqual([403, 'REQUEST_STANDING_NONE']);
    expect(await refusedCode(STRANGER, { targetType: 'group.lifecycle', targetId: group, change: { action: 'rename', name } })).toEqual([403, 'REQUEST_STANDING_NONE']);
    const id = await fileOk(owner, { targetType: 'group.lifecycle', targetId: group, change: { action: 'rename', name } });
    expect((await decide(ROOT, id)).status).toBe(200);
    expect((await pool.query('SELECT name FROM groups WHERE id = $1', [group])).rows[0].name).toBe(name);
    expect((await pool.query('SELECT display_name FROM principals WHERE id = $1', [group])).rows[0].display_name).toBe(name);
    expect((await auditRows('group.update', group)).pop().metadata).toMatchObject({ name, approvalId: id });
  });

  it('L3: a rename filed against a name that changed lapses; a description or a binding is no field of it', async () => {
    const group = await makeGroup();
    const id = await fileOk(OPERATOR, { targetType: 'group.lifecycle', targetId: group, change: { action: 'rename', name: `ucr-s7-a-${tag()}` } });
    await pool.query('UPDATE groups SET name = $2 WHERE id = $1', [group, `ucr-s7-b-${tag()}`]);
    const stale = await decide(ROOT, id);
    expect([stale.status, stale.json?.code, (await approvalRow(id)).status]).toEqual([409, 'EDIT_STALE', 'lapsed']);
    for (const key of ['description', 'identityProviderId', 'externalGroupRef', 'featured']) {
      expect(await refusedCode(OPERATOR, { targetType: 'group.lifecycle', targetId: group, change: { action: 'rename', name: `ucr-s7-${tag()}`, [key]: 'x' } }))
        .toEqual([422, 'INVALID_ACCESS_REQUEST']);
    }
  });

  it('L4: a delete inherits the direct refusals at decide, the token unspent; empty, it terminates the principal; a Group owner never files it', async () => {
    const { group, owner } = await ownedGroup();
    expect(await refusedCode(owner, { targetType: 'group.lifecycle', targetId: group, change: { action: 'delete' } })).toEqual([403, 'REQUEST_STANDING_NONE']);
    const id = await fileOk(OPERATOR, { targetType: 'group.lifecycle', targetId: group, change: { action: 'delete' } });
    const populated = await decide(ROOT, id);
    expect([populated.status, populated.json?.code, await tokenConsumed(populated.tokenId), (await approvalRow(id)).status]).toEqual([409, 'GROUP_NOT_EMPTY', false, 'pending']);
    await pool.query('DELETE FROM group_members WHERE group_id = $1', [group]);
    const stewards = await decide(ROOT, id);
    expect([stewards.status, stewards.json?.code]).toEqual([409, 'GROUP_HAS_STEWARDS']);
    await pool.query('DELETE FROM group_stewards WHERE group_id = $1', [group]);
    expect((await decide(ROOT, id)).status).toBe(200);
    expect((await pool.query('SELECT 1 FROM groups WHERE id = $1', [group])).rows).toEqual([]);
    expect((await pool.query('SELECT status FROM principals WHERE id = $1', [group])).rows[0].status).toBe('terminated');
    expect((await auditRows('group.delete', group)).pop().metadata).toMatchObject({ approvalId: id, principalTerminated: true });
  });

  it('L5: section 6: a create whose requested name was taken after filing lapses EDIT_STALE', async () => {
    const name = `ucr-s7-race-${tag()}`;
    const id = await fileOk(OPERATOR, { targetType: 'group.lifecycle', change: { action: 'create', name } });
    await insertGroupRow(pool, { name });
    const stale = await decide(ROOT, id);
    expect([stale.status, stale.json?.code, (await approvalRow(id)).status]).toEqual([409, 'EDIT_STALE', 'lapsed']);
  });

  it('L6: section 6: a Group deleted after filing lapses the request EDIT_STALE', async () => {
    const group = await makeGroup();
    const id = await fileOk(OPERATOR, { targetType: 'group.lifecycle', targetId: group, change: { action: 'rename', name: `ucr-s7-gone-${tag()}` } });
    await groupService.remove(group, SYSTEM);
    const stale = await decide(ROOT, id);
    expect([stale.status, stale.json?.code, (await approvalRow(id)).status]).toEqual([409, 'EDIT_STALE', 'lapsed']);
  });
});

describe('(O) group.ownership_status', () => {
  it("O1: a live owner files a disable; a root session decides with the decision's one step-up as the evidence; the audit row carries it", async () => {
    const { group, owner } = await ownedGroup();
    const id = await fileOk(owner, { targetType: 'group.ownership_status', targetId: group, change: { enabled: false } });
    const operator = await decide(OPERATOR, id);
    expect([operator.status, operator.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    const approved = await decide(ROOT, id);
    expect([approved.status, (await pool.query('SELECT status FROM principals WHERE id = $1', [group])).rows[0].status]).toEqual([200, 'disabled']);
    expect((await auditRows('group.principal_disable', group)).pop().metadata).toMatchObject({
      approvalId: id, from: 'active', to: 'disabled', stepUpTokenId: approved.tokenId, targetType: 'group.ownership_status',
    });
    expect((await pool.query(`SELECT 1 FROM step_up_tokens WHERE principal_id = $1 AND action = 'group.ownership_status'`, [ROOT.principalId])).rows).toEqual([]);
    expect(await refusedCode(OPERATOR, { targetType: 'group.ownership_status', targetId: group, change: { enabled: false } })).toEqual([409, 'ALREADY_HELD']);
    const enable = await fileOk(OPERATOR, { targetType: 'group.ownership_status', targetId: group, change: { enabled: true } });
    await pool.query("UPDATE principals SET status = 'active' WHERE id = $1", [group]);
    const stale = await decide(ROOT, enable);
    expect([stale.status, stale.json?.code]).toEqual([409, 'EDIT_STALE']);
    expect(await refusedCode(STRANGER, { targetType: 'group.ownership_status', targetId: group, change: { enabled: false } })).toEqual([403, 'REQUEST_STANDING_NONE']);
    expect(await refusedCode(OPERATOR, { targetType: 'group.ownership_status', targetId: group, change: {} })).toEqual([422, 'ENABLED_REQUIRED']);
  });
});

describe('(E) the evidence (section 5.3)', () => {
  const forgedFor = (principalId: string) => ({ tokenId: crypto.randomUUID(), method: 'password', approvalId: crypto.randomUUID(), deciderPrincipalId: principalId });
  const attempt = async (principalId: string, act: (within: any) => Promise<unknown>): Promise<string> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await act({ transaction: client, ledger: {}, evidence: forgedFor(principalId) });
      return 'applied';
    } catch (e) {
      return String((e as { code?: string }).code);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  };

  it('E1: the manager appointment refuses evidence no decision consumed', async () => {
    const { group, owner } = await ownedGroup();
    const appointee = await person('e1', 'user');
    await addMember(group, appointee.principalId);
    const caller = { authMethod: 'session', principalId: owner.principalId, chainLength: 0 };
    const actor = { handle: 'owner', principalId: owner.principalId, authMethod: 'session' };
    expect(await attempt(owner.principalId, (w) => groupStewardService.appointManagerAsOwner(group, { accountPrincipalId: appointee.principalId }, caller, '', actor, w))).toBe('STEP_UP_REQUIRED');
    expect(await stewardRow(group, appointee.principalId)).toBeNull();
  });

  it('E2: the manager removal refuses evidence no decision consumed', async () => {
    const { group, owner } = await ownedGroup();
    const manager = await person('e2', 'user');
    await addMember(group, manager.principalId);
    await addSteward(group, manager.principalId, 'manager');
    const caller = { authMethod: 'session', principalId: owner.principalId, chainLength: 0 };
    const actor = { handle: 'owner', principalId: owner.principalId, authMethod: 'session' };
    expect(await attempt(owner.principalId, (w) => groupStewardService.removeManagerAsOwner(group, manager.principalId, caller, '', actor, w))).toBe('STEP_UP_REQUIRED');
    expect((await stewardRow(group, manager.principalId)).role).toBe('manager');
  });

  it('E3: the ownership status act refuses evidence no decision consumed', async () => {
    const group = await makeGroup();
    const actor = { handle: 'root', principalId: ROOT.principalId, authMethod: 'session' };
    expect(await attempt(ROOT.principalId, (w) => groupService.setOwnershipStatus(group, { enabled: false, reason: 'drill' }, actor, { token: '', principalId: ROOT.principalId }, w))).toBe('STEP_UP_REQUIRED');
    expect((await pool.query('SELECT status FROM principals WHERE id = $1', [group])).rows[0].status).toBe('active');
  });
});

describe('(P) profile.assignment', () => {
  it('P1: an operator files an assign to an Account and to a Group; a root session alone decides; the unassign removes the row', async () => {
    const profile = await publishedProfile(PROJECT);
    const account = await person('p1', 'user');
    const group = await makeGroup();
    const toAccount = await fileOk(OPERATOR, { targetType: 'profile.assignment', targetId: profile, granteePrincipalId: account.principalId, change: { action: 'assign' } });
    const toGroup = await fileOk(OPERATOR, { targetType: 'profile.assignment', targetId: profile, granteePrincipalId: group, granteeType: 'group', change: { action: 'assign' } });
    const operator = await decide(OPERATOR2, toAccount);
    expect([operator.status, operator.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    expect((await decide(ROOT, toAccount)).status).toBe(200);
    expect((await decide(ROOT, toGroup)).status).toBe(200);
    const rows = (await pool.query('SELECT assignee_type, assignee_id FROM access_profile_assignments WHERE profile_id = $1 ORDER BY assignee_type', [profile])).rows;
    expect(rows.map((row: any) => [row.assignee_type, String(row.assignee_id)])).toEqual([['group', group], ['principal', account.principalId]]);
    expect((await auditRows('profile.assign', profile)).pop().metadata).toMatchObject({ approvalId: toGroup, assigneeType: 'group', targetType: 'profile.assignment' });
    const off = await fileOk(OPERATOR, { targetType: 'profile.assignment', targetId: profile, granteePrincipalId: account.principalId, change: { action: 'unassign' } });
    expect((await decide(ROOT, off)).status).toBe(200);
    expect((await pool.query('SELECT 1 FROM access_profile_assignments WHERE profile_id = $1 AND assignee_id = $2', [profile, account.principalId])).rows).toEqual([]);
    expect((await auditRows('profile.unassign', profile)).pop().metadata).toMatchObject({ approvalId: off });
  });

  it('P2: the refusals: a member of a Group grantee decides nothing; an unpublished profile, a Connector grantee, an ordinary user, an absent or held row', async () => {
    const profile = await publishedProfile(PROJECT);
    const draft = await accessProfileService.create({ name: `ucr-s7-draft-${tag()}` }, SYSTEM);
    const account = await person('p2', 'user');
    const connector = await connectorOf(account.principalId, ['tasks:read']);
    expect(await refusedCode(OPERATOR, { targetType: 'profile.assignment', targetId: draft.id, granteePrincipalId: account.principalId, change: { action: 'assign' } })).toEqual([409, 'PROFILE_UNPUBLISHED']);
    expect(await refusedCode(OPERATOR, { targetType: 'profile.assignment', targetId: profile, granteePrincipalId: connector.principalId, change: { action: 'assign' } })).toEqual([422, 'GRANTEE_INERT']);
    expect(await refusedCode(STRANGER, { targetType: 'profile.assignment', targetId: profile, change: { action: 'assign' } })).toEqual([403, 'REQUEST_STANDING_NONE']);
    expect(await refusedCode(OPERATOR, { targetType: 'profile.assignment', targetId: crypto.randomUUID(), granteePrincipalId: account.principalId, change: { action: 'assign' } })).toEqual([404, 'TARGET_NOT_FOUND']);
    expect(await refusedCode(OPERATOR, { targetType: 'profile.assignment', targetId: profile, granteePrincipalId: account.principalId, change: { action: 'unassign' } })).toEqual([404, 'ASSIGNMENT_NOT_FOUND']);
    await accessProfileService.assign(profile, { assigneeType: 'principal', assigneeId: account.principalId }, SYSTEM);
    expect(await refusedCode(OPERATOR, { targetType: 'profile.assignment', targetId: profile, granteePrincipalId: account.principalId, change: { action: 'assign' } })).toEqual([409, 'ALREADY_HELD']);
    const glass = await breakGlass();
    const group = await makeGroup();
    const forGroup = await fileOk(OPERATOR, { targetType: 'profile.assignment', targetId: profile, granteePrincipalId: group, granteeType: 'group', change: { action: 'assign' } });
    await addMember(group, glass.principalId);
    const refused = await decide(glass, forGroup);
    expect([refused.status, refused.json?.code, refused.json?.cases]).toEqual([403, 'SELF_DECISION_REFUSED', ['b']]);
  });
});

describe('(P3) a profile that moved', () => {
  it('P3: section 6: a profile republished after filing lapses the request', async () => {
    const profile = await publishedProfile(PROJECT);
    const id = await fileOk(OPERATOR, { targetType: 'profile.assignment', targetId: profile, granteePrincipalId: STRANGER.principalId, change: { action: 'assign' } });
    const version = await accessProfileService.createVersion(profile,
      [{ resourceType: 'project', selectorForm: 'exact', selectorIds: [PROJECT], verbs: ['read', 'write'] }], SYSTEM);
    await accessProfileService.publish(profile, version.id, SYSTEM);
    const stale = await decide(ROOT, id);
    expect([stale.status, stale.json?.code, (await approvalRow(id)).status]).toEqual([409, 'EDIT_STALE', 'lapsed']);
    expect((await pool.query('SELECT 1 FROM access_profile_assignments WHERE profile_id = $1', [profile])).rows).toEqual([]);
  });

  it('P4: section 6: an assignment changed after filing lapses the request EDIT_STALE', async () => {
    const profile = await publishedProfile(PROJECT);
    const account = await person('p4', 'user');
    const id = await fileOk(OPERATOR, { targetType: 'profile.assignment', targetId: profile, granteePrincipalId: account.principalId, change: { action: 'assign' } });
    await accessProfileService.assign(profile, { assigneeType: 'principal', assigneeId: account.principalId }, SYSTEM);
    const stale = await decide(ROOT, id);
    expect([stale.status, stale.json?.code, (await approvalRow(id)).status]).toEqual([409, 'EDIT_STALE', 'lapsed']);
  });
});

describe('(T) the lifetime (sections 5.4 and 7.4)', () => {
  it('T1: an added row is never kept: it carries an expiry, narrowed only to a shorter one; a lifecycle act is keep only', async () => {
    const group = await makeGroup();
    const account = await person('t1', 'user');
    expect(await refusedCode(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: account.principalId }, lifetime: { choice: 'keep' } }))
      .toEqual([422, 'INVALID_LIFETIME']);
    expect(await refusedCode(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: account.principalId, expiresAt: inDays(91) } }))
      .toEqual([422, 'INVALID_LIFETIME']);
    expect(await refusedCode(OPERATOR, { targetType: 'group.lifecycle', targetId: group, change: { action: 'rename', name: `ucr-s7-${tag()}` }, lifetime: { choice: 'until-date', revertAt: inDays(1) } }))
      .toEqual([422, 'INVALID_LIFETIME']);
    const id = await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: account.principalId, expiresAt: inDays(20) } });
    const later = await decide(ROOT, id, 'approve', { editedChange: { expiresAt: inDays(30) } });
    expect([later.status, later.json?.code]).toEqual([422, 'EDIT_ONLY_NARROWS']);
    const widened = await decide(ROOT, id, 'approve', { editedChange: { accountPrincipalId: STRANGER.principalId } });
    expect([widened.status, widened.json?.code]).toEqual([422, 'EDIT_ONLY_NARROWS']);
    const shorter = inDays(5);
    expect((await decide(ROOT, id, 'approve', { editedChange: { expiresAt: shorter } })).status).toBe(200);
    expect(new Date((await approvalRow(id)).revert_at).toISOString()).toBe(new Date(shorter).toISOString());
  });

  it('T2: section 7.4: the sweep removes the member, the manager and the assignment on their date, audited as the direct act and once', async () => {
    const { group } = await ownedGroup();
    const member = await person('t2-member', 'user');
    const manager = await person('t2-manager', 'user');
    await addMember(group, manager.principalId);
    const profile = await publishedProfile(PROJECT);
    const assignee = await person('t2-assignee', 'user');
    const expiresAt = soon();
    const ids = [
      await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: member.principalId, expiresAt } }),
      await fileOk(OPERATOR, { targetType: 'group.steward', targetId: group, change: { action: 'appoint', accountPrincipalId: manager.principalId, role: 'manager', expiresAt } }),
      await fileOk(OPERATOR, { targetType: 'profile.assignment', targetId: profile, granteePrincipalId: assignee.principalId, change: { action: 'assign', expiresAt } }),
    ];
    for (const id of ids) expect((await decide(ROOT, id)).status).toBe(200);
    // Not due yet: the sweep leaves them.
    await changeRevertService.sweepChangeReverts();
    expect((await memberRow(group, member.principalId)).source).toBe('local');
    await waitPast(expiresAt);
    const swept = await changeRevertService.sweepChangeReverts();
    expect(swept.reverted).toEqual(expect.arrayContaining(ids));
    expect([await memberRow(group, member.principalId), await stewardRow(group, manager.principalId)]).toEqual([null, null]);
    expect((await pool.query('SELECT 1 FROM access_profile_assignments WHERE profile_id = $1', [profile])).rows).toEqual([]);
    for (const id of ids) {
      const row = await approvalRow(id);
      expect([row.reverted_at !== null, (await pool.query(`SELECT 1 FROM approval_events WHERE approval_id = $1 AND action = 'approval.reverted'`, [id])).rows.length]).toEqual([true, 1]);
    }
    expect((await auditRows('group.steward_remove', group)).pop().metadata).toMatchObject({ standing: 'system', approvalId: ids[1], role: 'manager' });
    expect((await auditRows('group.member_remove', group)).pop().metadata).toMatchObject({ approvalId: ids[0] });
    const again = await changeRevertService.sweepChangeReverts();
    expect(again.reverted.filter((id: string) => ids.includes(id))).toEqual([]);
  });

  it('T3: section 7.4: a row someone changed since is left as it is and the revert says why', async () => {
    const group = await makeGroup();
    const account = await person('t3', 'user');
    const expiresAt = soon();
    const id = await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: account.principalId, expiresAt } });
    expect((await decide(ROOT, id)).status).toBe(200);
    // The row went and came back by the direct door: a new row, not this decision's.
    await pool.query('DELETE FROM group_members WHERE group_id = $1 AND account_principal_id = $2', [group, account.principalId]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await addMember(group, account.principalId);
    await waitPast(expiresAt);
    await changeRevertService.sweepChangeReverts();
    expect(await memberRow(group, account.principalId)).not.toBeNull();
    const events = (await pool.query(`SELECT metadata FROM approval_events WHERE approval_id = $1 AND action = 'approval.reverted'`, [id])).rows;
    expect(events).toHaveLength(1);
    expect(parseJson(events[0].metadata)).toMatchObject({ removed: false, outcome: 'changed-since' });
  });
});

describe('(R) the terminal revert', () => {
  it("T4: section 7.4 row 1: a member added until-task leaves at the task's terminal; one added until a date stays", async () => {
    const created = await call(ROOT, 'POST', '/tasks', { title: `UCR S7 T4 ${tag()}`, description: 'change-request drill', status: 'todo', project: PROJECT });
    expect(created.status).toBe(201);
    const task = String(created.json?.task?.id);
    const group = await makeGroup();
    const bound = await person('t4-bound', 'user');
    const dated = await person('t4-dated', 'user');
    const boundId = await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, relatedTaskId: task, lifetime: { choice: 'until-task' },
      change: { action: 'add', accountPrincipalId: bound.principalId } });
    const datedId = await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, relatedTaskId: task,
      change: { action: 'add', accountPrincipalId: dated.principalId } });
    expect((await decide(ROOT, boundId)).status).toBe(200);
    expect((await decide(ROOT, datedId)).status).toBe(200);
    await pool.query("UPDATE tasks SET status = 'review', verifier_principal_id = $2 WHERE id = $1", [task, ROOT.principalId]);
    const completed = await call(ROOT, 'PATCH', `/tasks/${task}`, { status: 'completed' }, { 'Idempotency-Key': `ucr-s7-t4-${crypto.randomUUID()}` });
    expect(completed.status).toBe(200);
    expect(await memberRow(group, bound.principalId)).toBeNull();
    expect((await memberRow(group, dated.principalId)).source).toBe('local');
    expect((await approvalRow(boundId)).reverted_at).not.toBeNull();
  });
});

describe('(D) what the tool says', () => {
  it('D1: section 7.4: the MCP lifetime text names every target that expires, and every Group-plane filer and decider rule', () => {
    const { MCP_TOOLS } = require('../mcp/registry');
    const { EXPIRING_TARGETS } = require('../services/ChangeLifetime');
    const tool = MCP_TOOLS.find((entry: { name: string }) => entry.name === 'relayhall_access_request');
    const lifetime = String(tool.inputSchema.properties.lifetime.description);
    for (const target of EXPIRING_TARGETS) expect([target, lifetime.includes(target)]).toEqual([target, true]);
    for (const clause of ['a live owner or manager of a Group files its group.member', 'a group.steward manager row by root, an administrator or a live owner of the Group']) {
      expect([clause, String(tool.description).includes(clause)]).toEqual([clause, true]);
    }
  });
});

describe('(F) the filing planes', () => {
  it("F1: section 12 Q26 (a): a Group owner's Connector files over MCP and over REST; it never decides; a credential that cannot read the Group sees it as absent", async () => {
    const { group, owner } = await ownedGroup();
    const connector = await connectorOf(owner.principalId, ['principals:read', 'tasks:read', 'tasks:write']);
    const account = await person('f1', 'user');
    await mcpCall(connector, 'relayhall_brief_compile', { session: true });
    const filed = await mcpCall(connector, 'relayhall_access_request', {
      action: 'file', kind: 'change', targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: account.principalId }, reason: REASON,
    });
    expect(mcpFailed(filed)).toBe(false);
    const previewed = await mcpCall(connector, 'relayhall_access_request', { action: 'preview', targetType: 'group.steward', targetId: group });
    expect([mcpFailed(previewed), mcpJson(previewed).requestable[0].deciders.map((d: any) => d.standing)]).toEqual([false, ['root', 'administrator', 'owner']]);
    const rest = await call(connector, 'POST', '/delegation/access-requests', {
      kind: 'change', targetType: 'group.lifecycle', targetId: group, change: { action: 'rename', name: `ucr-s7-${tag()}` }, reason: REASON,
    });
    expect(rest.status).toBe(202);
    const stepUp = await stepUpService.mint(owner.principalId, 'approval.decide', String(rest.json.approval.id), 'password');
    const bearerDecide = await call(connector, 'POST', `/approvals/${rest.json.approval.id}/approve`, { stepUpToken: stepUp.token });
    expect([bearerDecide.status, bearerDecide.json?.code]).toEqual([403, 'SESSION_ONLY']);
    const blind = await connectorOf(owner.principalId, ['tasks:read']);
    const concealed = await call(blind, 'POST', '/delegation/access-requests', {
      kind: 'change', targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: account.principalId }, reason: REASON,
    });
    expect([concealed.status, concealed.json?.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    const concealedGroup = await call(blind, 'POST', '/delegation/access-requests', {
      kind: 'change', targetType: 'group.ownership_status', targetId: group, change: { enabled: false }, reason: REASON,
    });
    expect([concealedGroup.status, concealedGroup.json?.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    // A Connector of an Account that stewards nothing has no standing.
    const none = await connectorOf(STRANGER.principalId, ['principals:read']);
    const refused = await call(none, 'POST', '/delegation/access-requests', {
      kind: 'change', targetType: 'group.member', targetId: group, change: { action: 'add', accountPrincipalId: account.principalId }, reason: REASON,
    });
    expect([refused.status, refused.json?.code]).toEqual([403, 'REQUEST_STANDING_NONE']);
  });

  it('F2: the preview answers each target with its deciders, reads the Group and writes nothing', async () => {
    const { group, owner } = await ownedGroup();
    const profile = await publishedProfile(PROJECT);
    const count = async (): Promise<number> => (await pool.query('SELECT COUNT(*)::int AS n FROM approvals')).rows[0].n;
    const before = await count();
    const previewOf = async (who: Caller, query: string): Promise<any> => {
      const answer = await call(who, 'GET', `/approvals/requests/preview?${query}`);
      expect(answer.status).toBe(200);
      return answer.json;
    };
    const deciders = (answer: any): string[] => answer.requestable[0].deciders.map((d: any) => d.standing);
    expect(deciders(await previewOf(owner, `targetType=group.member&targetId=${group}`))).toEqual(['root']);
    expect(deciders(await previewOf(owner, `targetType=group.steward&targetId=${group}`))).toEqual(['root', 'administrator', 'owner']);
    expect(deciders(await previewOf(owner, `targetType=group.ownership_status&targetId=${group}`))).toEqual(['root']);
    expect((await previewOf(owner, `targetType=group.lifecycle&targetId=${group}`)).requestable[0].fields).toEqual(['action', 'name', 'description']);
    expect((await previewOf(STRANGER, `targetType=group.member&targetId=${group}`)).refused).toEqual([{ targetType: 'group.member', code: 'REQUEST_STANDING_NONE' }]);
    expect((await previewOf(STRANGER, 'targetType=group.lifecycle')).refused).toEqual([{ targetType: 'group.lifecycle', code: 'REQUEST_STANDING_NONE' }]);
    expect(deciders(await previewOf(OPERATOR, 'targetType=group.lifecycle'))).toEqual(['root']);
    const assignment = await previewOf(OPERATOR, `targetType=profile.assignment&targetId=${profile}&granteePrincipalId=${STRANGER.principalId}`);
    expect([assignment.requestable[0].grantees, deciders(assignment)]).toEqual(['any', ['root']]);
    expect(await count()).toBe(before);
  });

  it("F3: section 6: the decider's view names the edges of a removal", async () => {
    const { group } = await ownedGroup();
    const account = await person('f3', 'user');
    await addMember(group, account.principalId);
    const id = await fileOk(OPERATOR, { targetType: 'group.member', targetId: group, change: { action: 'remove', accountPrincipalId: account.principalId } });
    const item = await hubItem(ROOT, id);
    expect(item.decidable).toBe(true);
    expect((await decide(ROOT, id)).status).toBe(200);
    const diff = parseJson((await approvalRow(id)).change_spec).diff;
    expect(diff.relationships).toEqual([{
      principal: { type: 'principal', id: account.principalId }, object: `group:${group}`, action: 'member', before: true, after: false, via: 'membership', state: 'removed',
    }]);
  });

  it('F4: section 7.4: a removal offers keep alone, an addition its date or a task', () => {
    const { lifetimeOffer } = require('../services/ChangeLifetime');
    expect(lifetimeOffer('group.member', null, true)).toMatchObject({ options: ['keep'], preselected: 'keep' });
    expect(lifetimeOffer('group.member', null)).toMatchObject({ options: ['until-date', 'until-task'], preselected: 'until-date' });
  });
});
