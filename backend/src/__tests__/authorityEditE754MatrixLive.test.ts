/**
 * Owner rulings E754 and E768, the acceptance matrix of an appointed Main's key
 * edit, plus E755 (a role promotion never widens a key already seeded with a
 * narrowing).
 *
 * E754: "With RELAYHALL_MAIN_DERIVATION off, widening an appointed Main's key
 * edits its stored scopes as at beta.128; narrowing applies as designed."
 * E768: with the switch off, a Main-key edit that both adds and removes scopes
 * is measured against what the key actually holds, as at beta.128; added
 * scopes are stored; a remove-only request is still a narrowing.
 *
 * Every row runs against a REAL PostgreSQL, the PRODUCTION router and the MCP
 * ingress, and asserts the HTTP code, the direction, the stored and the
 * narrowed lists after the act, and the edited key's own token: the scopes the
 * server resolves for it (whoami) and two real acts with it.
 *
 * The expected values come from the rule as the rulings state it (`expected`):
 *   - switch OFF, Main key: the edit is measured against what the key holds
 *     (stored minus narrowed). A requested scope it does not hold is added to
 *     the stored list; a held scope the request leaves out is narrowed; the
 *     role's base outside the request is narrowed as designed. Direction:
 *     widening when the request adds anything, else narrowing. Request size
 *     and history never change it.
 *   - switch ON, Main key: the designed view (role base minus narrowed), as at
 *     the base release: only narrowed_scopes is written.
 *   - non-Main key: the stored list is the edited set, either mode.
 *
 * Key kinds: (a) a seeded any-transport Main key; (b) an mcp-pinned Main key the
 * seed never narrowed; (c) a seeded Main key missing a role scope that is
 * neither stored nor narrowed; (d) a Main key whose stored list holds
 * tasks:write, its Account demoted from editor to viewer; (e) a Connector key
 * that is not a Main. Acts: root's widening PATCH, the key's own ask over MCP
 * decided by root, a narrowing, a mixed edit, a dated widening and its revert,
 * a change request credential.scopes decided by root; each with the switch off
 * and on. Large edits on kinds (b) and (c): widening by 16-19 added scopes, the
 * full role base, the role base minus one unheld scope, the key's own 23-scope
 * ask filed and decided, and the mixed intent padded with 0/14/16/30 scopes.
 *
 * DESTRUCTIVE: writes principals, credentials, services, approvals, projects,
 * phases, tasks, step-up tokens and audit rows. It refuses any deployment
 * database and any non-local host, and FAILS - never skips - without a
 * disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the E754 matrix measures stored credential and approval rows, '
    + 'so it never skips. Load database/init.sql into a disposable database, run npm run migrate, and point '
    + 'RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('E754 matrix refuses a non-disposable database target');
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
const { delegationService } = require('../services/DelegationService');
const { authorityEditExecutor } = require('../services/AuthorityEditExecutor');
const { scopesForRole, delegableScopes } = require('../utils/identityScopes');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(240_000);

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
interface Answer { status: number; json: any; text: string }
type Kind = 'a' | 'b' | 'c' | 'd' | 'e';
type Mode = 'on' | 'off';
interface Key extends Bearer { kind: Kind; owner: Caller; ownerRole: string }
interface KeyRow { stored: string[]; narrowed: string[] }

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

async function mcpCall(who: Bearer, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: who.headers.Authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}
const mcpText = (answer: Answer): string => String(answer.json?.result?.content?.[0]?.text ?? answer.json?.error?.message ?? '');
const mcpFailed = (answer: Answer): boolean => Boolean(answer.json?.result?.isError) || Boolean(answer.json?.error);

const tag = (): string => crypto.randomBytes(5).toString('hex');
const key = (label: string): string => `e754m-${label}-${crypto.randomUUID()}`;
const parseJson = (value: unknown): any => (typeof value === 'string' ? JSON.parse(value) : value);
const sorted = (values: readonly string[]): string[] => [...new Set(values)].sort();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const uniq = (values: readonly string[]): string[] => [...new Set(values)];
const minus = (values: readonly string[], drop: readonly string[]): string[] => values.filter((s) => !drop.includes(s));
const sameSet = (a: readonly string[], b: readonly string[]): boolean => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const REASON = 'E754 matrix: the run must create phases on this project to finish the handover.';
const BASE_SCOPES = ['tasks:read', 'tasks:write', 'projects:read', 'principals:read'];
const PHASES = ['phases:read', 'phases:write'];
const KEEP = { choice: 'keep' };

let ROOT: Caller;          // role admin: root, the editor and decider of every row
let OPERATOR: Caller;      // an administrator, not root
let OP_CONN: Bearer;       // the operator's Connector: files the change requests over REST
let ROOT_PROJECT: string;

async function makeAccount(role: string, label: string): Promise<Caller> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`e754m-${label}-${tag()}`, role],
  );
  const principalId = String(result.rows[0].id);
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function registerConnector(owner: Caller, transport: 'any' | 'mcp'): Promise<Bearer> {
  const slug = `e754m-connector-${tag()}`;
  const registered = await call(owner, 'POST', '/services', {
    slug, name: slug, description: 'E754 matrix connector.', kind: 'connector',
    issueCredential: { scopes: BASE_SCOPES, label: slug, transport },
  });
  expect([registered.status, registered.json?.code]).toEqual([201, undefined]);
  const found = await pool.query('SELECT principal_id FROM services WHERE slug = $1', [slug]);
  const secret = String(registered.json.onboarding.credential.secretOnce);
  return {
    label: slug, principalId: String(found.rows[0].principal_id),
    credentialId: String(registered.json.onboarding.credential.credentialId), headers: { Authorization: `Bearer ${secret}` },
  };
}

async function stepUp(who: Caller, action: string, id: string): Promise<string> {
  return (await stepUpService.mint(who.principalId, action, id.toLowerCase(), 'password')).token;
}

async function rowOf(id: string): Promise<KeyRow> {
  const found = (await pool.query('SELECT scopes, narrowed_scopes FROM principal_credentials WHERE id = $1', [id])).rows[0];
  return { stored: parseJson(found.scopes) ?? [], narrowed: parseJson(found.narrowed_scopes) ?? [] };
}

async function appoint(owner: Caller, connectorId: string, why: string): Promise<void> {
  const appointed = await call(owner, 'POST', `/principals/${connectorId}/owner-control`, {
    enabled: true, reason: why, stepUpToken: await stepUp(owner, 'principal.owner_control', connectorId),
  });
  expect([appointed.status, appointed.json?.code]).toEqual([200, undefined]);
}

async function bootstrap(who: Bearer): Promise<void> {
  principalService.clearCacheForTests();
  const bootstrapped = await mcpCall(who, 'relayhall_brief_compile', { session: true });
  expect(mcpFailed(bootstrapped) ? mcpText(bootstrapped) : 'bootstrapped').toBe('bootstrapped');
}

/** One fresh key of the kind, owned by a fresh Account, bootstrapped on MCP. */
async function keyOf(kind: Kind): Promise<Key> {
  const ownerRole = kind === 'd' ? 'editor' : 'admin';
  const owner = await makeAccount(ownerRole, `owner-${kind}`);
  const made = await registerConnector(owner, kind === 'b' ? 'mcp' : 'any');
  if (kind !== 'e') await appoint(owner, made.principalId, `E754 matrix Main (${kind})`);
  const { narrowed } = await rowOf(made.credentialId);
  if (kind === 'a' || kind === 'c' || kind === 'd') expect(narrowed).toEqual(expect.arrayContaining(PHASES));
  if (kind === 'b' || kind === 'e') expect(narrowed).toEqual([]);
  if (kind === 'c') {
    // A scope the role gained after the seed: neither stored nor narrowed.
    await pool.query('UPDATE principal_credentials SET narrowed_scopes = $2::jsonb WHERE id = $1',
      [made.credentialId, JSON.stringify(minus(narrowed, ['phases:read']))]);
  }
  let role = ownerRole;
  if (kind === 'd') {
    await pool.query(`UPDATE principals SET role = 'viewer' WHERE id = $1`, [owner.principalId]);
    role = 'viewer';
    expect(sorted((await rowOf(made.credentialId)).stored)).toEqual(sorted(BASE_SCOPES));
  }
  await bootstrap(made);
  return { ...made, kind, owner, ownerRole: role };
}

async function setSwitch(mode: Mode): Promise<void> {
  process.env.RELAYHALL_MAIN_DERIVATION = mode;
  delete process.env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT;
  principalService.clearCacheForTests();
}

// ── the rule, as the rulings state it ───────────────────────────────────────

/** The Account role's base for a Main key: the chain's effective set over the role's delegable scopes. */
async function baseOf(target: Key): Promise<string[]> {
  const chain = await delegationService.resolveChain(target.principalId);
  const roleScopes = scopesForRole(target.ownerRole);
  return delegationService.effectiveScopes(chain, delegableScopes(roleScopes), roleScopes);
}

/** What an edit is measured against: switch on the designed view, switch off what the key holds. */
function viewOf(kind: Kind, mode: Mode, row: KeyRow, base: string[]): string[] {
  if (kind === 'e') return uniq(row.stored);
  return mode === 'on' ? minus(base, row.narrowed) : minus(row.stored, row.narrowed);
}

/** The scopes the server resolves for the key's token (DelegationService.scopesInForce's rule). */
function holdsOf(kind: Kind, mode: Mode, row: KeyRow, base: string[]): string[] {
  if (kind === 'e') return row.stored.filter((s) => base.includes(s));
  return mode === 'on' ? minus(base, row.narrowed) : minus(row.stored, row.narrowed).filter((s) => base.includes(s));
}

interface Expected { status: number; code?: string; direction?: 'widening' | 'narrowing'; sendAs: 'widening' | 'narrowing'; after: KeyRow }

/** The outcome of a requested scope set R on a key in `row`. */
function expected(target: Key, mode: Mode, row: KeyRow, base: string[], requested: string[]): Expected {
  const view = viewOf(target.kind, mode, row, base);
  const added = minus(requested, view);
  const direction = added.length > 0 ? 'widening' : 'narrowing';
  if (sameSet(view, requested)) return { status: 422, code: 'EDIT_NO_CHANGE', sendAs: direction, after: row };
  const roleScopes: string[] = scopesForRole(target.ownerRole);
  if (direction === 'widening' && !roleScopes.includes('root') && minus(added, roleScopes).length > 0) {
    return { status: 403, code: 'EXCEEDS_ACCOUNT_AUTHORITY', sendAs: direction, after: row };
  }
  if (target.kind === 'e') return { status: 200, direction, sendAs: direction, after: { stored: uniq(requested), narrowed: row.narrowed } };
  if (mode === 'on') {
    return {
      status: 200, direction, sendAs: direction,
      after: { stored: row.stored, narrowed: uniq([...row.narrowed.filter((s) => !base.includes(s)), ...minus(base, requested)]) },
    };
  }
  return {
    status: 200, direction, sendAs: direction,
    after: {
      stored: uniq([...row.stored, ...added]),
      narrowed: uniq([
        ...row.narrowed.filter((s) => !base.includes(s) && !requested.includes(s)),
        ...minus(base, requested),
        ...minus(view, requested),
      ]),
    },
  };
}

// ── the token ───────────────────────────────────────────────────────────────

/** The scopes the server resolves for the key's own token, over MCP. */
async function whoamiScopes(who: Bearer): Promise<string[]> {
  principalService.clearCacheForTests();
  const answer = await mcpCall(who, 'relayhall_principal_whoami', { response_format: 'detailed' });
  expect(mcpFailed(answer) ? mcpText(answer) : 'ok').toBe('ok');
  const text = mcpText(answer);
  const body = JSON.parse(text.slice(text.indexOf('{')));
  return sorted(body.scopes ?? []);
}

/** The key's REAL act for a scope, with its own token over MCP: true when it is served. */
async function acts(who: Bearer, scope: string): Promise<boolean> {
  let answer: Answer;
  if (scope === 'phases:write') {
    answer = await mcpCall(who, 'relayhall_phase_create', { projectId: ROOT_PROJECT, name: `E754 phase ${tag()}`, idempotencyKey: key('phase') });
  } else if (scope === 'phases:read') {
    answer = await mcpCall(who, 'relayhall_phase_list', { projectId: ROOT_PROJECT });
  } else if (scope === 'tasks:write') {
    answer = await mcpCall(who, 'relayhall_task_create', { title: `E754 task ${tag()}`, project: ROOT_PROJECT, idempotencyKey: key('task') });
  } else {
    throw new Error(`no act for ${scope}`);
  }
  if (!mcpFailed(answer)) return true;
  // A refusal must be the scope's own refusal, never an unrelated failure.
  expect(mcpText(answer)).toContain(scope);
  return false;
}

/** The token in `mode`: the resolved scopes equal the rule's, and two real acts agree with them. */
async function expectToken(target: Key, mode: Mode, row: KeyRow, base: string[]): Promise<Record<string, unknown>> {
  await setSwitch(mode);
  const holds = sorted(holdsOf(target.kind, mode, row, base));
  expect(await whoamiScopes(target)).toEqual(holds);
  const probe = target.kind === 'd' ? 'phases:read' : 'phases:write';
  const real: Record<string, boolean> = {};
  for (const scope of [probe, 'tasks:write']) {
    real[scope] = await acts(target, scope);
    expect([scope, real[scope]]).toEqual([scope, holds.includes(scope)]);
  }
  return real;
}

async function expectRow(target: Key, want: KeyRow): Promise<KeyRow> {
  const now = await rowOf(target.credentialId);
  expect({ stored: sorted(now.stored), narrowed: sorted(now.narrowed) })
    .toEqual({ stored: sorted(want.stored), narrowed: sorted(want.narrowed) });
  return now;
}

// ── the acts ────────────────────────────────────────────────────────────────

async function patch(target: Key, scopes: string[], direction: string | undefined, lifetime: Record<string, unknown> = KEEP): Promise<Answer> {
  if (direction === 'widening') {
    return call(ROOT, 'PATCH', `/credentials/${target.credentialId}`, {
      scopes, lifetime, stepUpToken: await stepUp(ROOT, 'credential.edit', target.credentialId),
    });
  }
  return call(ROOT, 'PATCH', `/credentials/${target.credentialId}`, { scopes });
}

async function decide(approvalId: string, body: Record<string, unknown> = {}): Promise<Answer> {
  return call(ROOT, 'POST', `/approvals/${approvalId}/approve`, { stepUpToken: await stepUp(ROOT, 'approval.decide', approvalId), ...body });
}

/** What each row observed, printed for the evidence Report. */
const MATRIX: Array<Record<string, unknown>> = [];

interface Ctx { target: Key; mode: Mode; base: string[]; before: KeyRow; view: string[] }

async function start(kind: Kind, mode: Mode): Promise<Ctx> {
  await setSwitch(mode);
  const target = await keyOf(kind);
  await setSwitch(mode);
  const base = await baseOf(target);
  const before = await rowOf(target.credentialId);
  return { target, mode, base, before, view: viewOf(kind, mode, before, base) };
}

/** A PATCH of the key's scope set to `requested` by root (with step-up when the rule says it widens). */
async function editRow(ctx: Ctx, act: string, requested: string[]): Promise<void> {
  const want = expected(ctx.target, ctx.mode, ctx.before, ctx.base, requested);
  await setSwitch(ctx.mode);
  const answer = await patch(ctx.target, requested, want.sendAs);
  const observed = { status: answer.status, code: answer.json?.code ?? undefined, direction: answer.json?.edit?.direction ?? undefined };
  MATRIX.push({ kind: ctx.target.kind, switch: ctx.mode, act, requested: requested.length, ...observed });
  expect(observed).toEqual({ status: want.status, code: want.code, direction: want.direction });
  const after = await expectRow(ctx.target, want.after);
  if (want.status === 200 && ctx.target.kind !== 'e') {
    expect(sorted(answer.json?.holdsNow ?? [])).toEqual(sorted(holdsOf(ctx.target.kind, ctx.mode, after, ctx.base)));
  }
  MATRIX[MATRIX.length - 1].real = await expectToken(ctx.target, ctx.mode, after, ctx.base);
}

/** The key's own authority-edit ask over MCP for `addScopes`, then root's decision. */
async function askRow(ctx: Ctx, act: string, addScopes: string[]): Promise<void> {
  await setSwitch(ctx.mode);
  const asked = await mcpCall(ctx.target, 'relayhall_access_request', {
    action: 'file', kind: 'authority-edit', object: { type: 'credential' }, addScopes, reason: REASON,
  });
  const inForce = holdsOf(ctx.target.kind, ctx.mode, ctx.before, ctx.base);
  const alreadyHeld = addScopes.filter((s) => ctx.view.includes(s) || inForce.includes(s));
  if (alreadyHeld.length > 0) {
    MATRIX.push({ kind: ctx.target.kind, switch: ctx.mode, act, filed: false, code: 'ALREADY_HELD' });
    expect([mcpFailed(asked), mcpText(asked)]).toEqual([true, expect.stringContaining('ALREADY_HELD')]);
    await expectRow(ctx.target, ctx.before);
    return;
  }
  expect(mcpFailed(asked) ? mcpText(asked) : 'filed').toBe('filed');
  const pending = (await pool.query(
    `SELECT id FROM approvals WHERE kind = 'authority-edit' AND edit_object_id = $1 AND status = 'pending' ORDER BY requested_at DESC LIMIT 1`,
    [ctx.target.credentialId])).rows[0];
  expect(pending).toBeDefined();
  const id = String(pending.id);
  // The filing snapshot is the set the edit is measured against, and the decider's view is not stale.
  const item = await call(ROOT, 'GET', `/approvals/${id}`);
  expect(item.status).toBe(200);
  const diff = item.json.approval.authorityEdit.diff[0];
  expect([diff.field, sorted(diff.before), sorted(diff.after)]).toEqual(['scopes', sorted(ctx.view), sorted([...ctx.view, ...addScopes])]);
  expect(item.json.decision.authorityEdit).toMatchObject({ stale: false });
  expect(sorted(item.json.decision.authorityEdit.added)).toEqual(sorted(addScopes));
  const want = expected(ctx.target, ctx.mode, ctx.before, ctx.base, [...ctx.view, ...addScopes]);
  const approved = await decide(id, { lifetime: KEEP });
  const observed = { status: approved.status, code: approved.json?.code ?? undefined, direction: approved.json?.edit?.direction ?? want.direction };
  MATRIX.push({ kind: ctx.target.kind, switch: ctx.mode, act, filed: true, stale: false, added: addScopes.length, ...observed });
  expect(observed).toEqual({ status: want.status, code: want.code, direction: want.direction });
  const after = await expectRow(ctx.target, want.after);
  MATRIX[MATRIX.length - 1].real = await expectToken(ctx.target, ctx.mode, after, ctx.base);
}

/** A dated widening (until a date) and its revert at that date: back to what the key held, no resurrection. */
async function datedRow(ctx: Ctx, requested: string[]): Promise<void> {
  const want = expected(ctx.target, ctx.mode, ctx.before, ctx.base, requested);
  await setSwitch(ctx.mode);
  const revertAt = new Date(Date.now() + 1500).toISOString();
  const answer = await patch(ctx.target, requested, want.sendAs, { choice: 'until-task', revertAt });
  const observed = { status: answer.status, code: answer.json?.code ?? undefined, direction: answer.json?.edit?.direction ?? undefined };
  const record: Record<string, unknown> = { kind: ctx.target.kind, switch: ctx.mode, act: 'dated', ...observed };
  MATRIX.push(record);
  expect(observed).toEqual({ status: want.status, code: want.code, direction: want.direction });
  const widened = await expectRow(ctx.target, want.after);
  if (want.status !== 200 || want.direction !== 'widening') {
    // Not a widening under this mode's rule: nothing to revert, and no approval was written.
    expect((await pool.query(`SELECT count(*)::int AS n FROM approvals WHERE edit_object_id = $1`, [ctx.target.credentialId])).rows[0].n).toBe(0);
    record.real = await expectToken(ctx.target, ctx.mode, widened, ctx.base);
    return;
  }
  record.realWidened = await expectToken(ctx.target, ctx.mode, widened, ctx.base);
  const approval = (await pool.query(
    `SELECT id, edit_before, edit_approved FROM approvals WHERE kind = 'authority-edit' AND edit_object_id = $1 AND status = 'approved'
      ORDER BY decided_at DESC LIMIT 1`, [ctx.target.credentialId])).rows[0];
  expect(sorted(parseJson(approval.edit_before).scopes)).toEqual(sorted(ctx.view));
  // The date arrives: the sweep reverts what the widening added, measured as the edit was.
  await sleep(Math.max(0, Date.parse(revertAt) - Date.now()) + 200);
  await setSwitch(ctx.mode);
  await authorityEditExecutor.sweepReverts();
  expect((await pool.query('SELECT edit_reverted_at FROM approvals WHERE id = $1', [approval.id])).rows[0].edit_reverted_at).not.toBeNull();
  const viewWidened = viewOf(ctx.target.kind, ctx.mode, widened, ctx.base);
  const back = expected(ctx.target, ctx.mode, widened, ctx.base, minus(viewWidened, minus(requested, ctx.view)));
  expect(back.direction).toBe('narrowing');
  const reverted = await expectRow(ctx.target, back.after);
  // No resurrection: what the widening added is held in NEITHER mode after the revert.
  record.realRevertedSameMode = await expectToken(ctx.target, ctx.mode, reverted, ctx.base);
  const other: Mode = ctx.mode === 'on' ? 'off' : 'on';
  record.realRevertedOtherMode = await expectToken(ctx.target, other, reverted, ctx.base);
  for (const mode of [ctx.mode, other]) {
    const held = holdsOf(ctx.target.kind, mode, reverted, ctx.base);
    expect(held.filter((s) => minus(requested, ctx.view).includes(s))).toEqual([]);
  }
}

/** A change request credential.scopes filed by an operator's Connector and decided by root. */
async function changeRow(ctx: Ctx, requested: string[]): Promise<void> {
  const want = expected(ctx.target, ctx.mode, ctx.before, ctx.base, requested);
  await setSwitch(ctx.mode);
  const filed = await call(OP_CONN, 'POST', '/delegation/access-requests', {
    kind: 'change', reason: REASON, targetType: 'credential.scopes', targetId: ctx.target.credentialId, change: { scopes: requested },
  });
  if (want.code === 'EDIT_NO_CHANGE') {
    MATRIX.push({ kind: ctx.target.kind, switch: ctx.mode, act: 'change-request', status: filed.status, code: filed.json?.code });
    expect([filed.status, filed.json?.code]).toEqual([422, 'EDIT_NO_CHANGE']);
    await expectRow(ctx.target, ctx.before);
    return;
  }
  expect([filed.status, filed.json?.code]).toEqual([202, undefined]);
  const id = String(filed.json.approval.id);
  const filedBefore = parseJson((await pool.query('SELECT change_spec FROM approvals WHERE id = $1', [id])).rows[0].change_spec);
  expect(sorted(filedBefore?.before?.scopes ?? [])).toEqual(sorted(ctx.view));
  const approved = await decide(id);
  const observed = { status: approved.status, code: approved.json?.code ?? undefined };
  MATRIX.push({ kind: ctx.target.kind, switch: ctx.mode, act: 'change-request', direction: want.direction, ...observed });
  expect(observed).toEqual({ status: want.status, code: want.code });
  if (want.status === 200) {
    expect(approved.json?.approval?.status).toBe('approved');
    expect((await pool.query('SELECT applied_at FROM approvals WHERE id = $1', [id])).rows[0].applied_at).not.toBeNull();
  }
  const after = await expectRow(ctx.target, want.after);
  MATRIX[MATRIX.length - 1].real = await expectToken(ctx.target, ctx.mode, after, ctx.base);
}

/** The scopes each kind gains in a widening: kind d's viewer role carries no write scope. */
const ADDED = (kind: Kind): string[] => (kind === 'd' ? ['phases:read'] : PHASES);

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ROOT = await makeAccount('admin', 'root');
  OPERATOR = await makeAccount('operator', 'operator');
  OP_CONN = await registerConnector(OPERATOR, 'any');
  const project = await call(ROOT, 'POST', '/projects', { name: `E754 matrix ${tag()}` });
  expect(project.status).toBe(201);
  ROOT_PROJECT = String(project.json.project.id);
});

const PREV_DERIVATION = process.env.RELAYHALL_MAIN_DERIVATION;
const PREV_ALIAS = process.env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT;
afterEach(() => {
  if (PREV_DERIVATION === undefined) delete process.env.RELAYHALL_MAIN_DERIVATION;
  else process.env.RELAYHALL_MAIN_DERIVATION = PREV_DERIVATION;
  if (PREV_ALIAS === undefined) delete process.env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT;
  else process.env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT = PREV_ALIAS;
  principalService.clearCacheForTests();
});

afterAll(async () => {
  console.log(`E754-MATRIX ${JSON.stringify(MATRIX)}`);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

const KINDS: Kind[] = ['a', 'b', 'c', 'd', 'e'];
const MODES: Mode[] = ['off', 'on'];

describe.each(MODES)('E754/E768 matrix, switch %s', (mode) => {
  describe.each(KINDS)('key kind (%s)', (kind) => {
    it(`(${kind}) ${mode} widen: root's PATCH adding the phase scopes`, async () => {
      const ctx = await start(kind, mode);
      await editRow(ctx, 'widen', [...BASE_SCOPES, ...ADDED(kind)]);
    });

    it(`(${kind}) ${mode} ask: the key's own ask over MCP, filed against the set it is measured against, decided by root`, async () => {
      const ctx = await start(kind, mode);
      await askRow(ctx, 'ask', ADDED(kind));
    });

    it(`(${kind}) ${mode} narrow: a remove-only request (drops projects:read)`, async () => {
      const ctx = await start(kind, mode);
      await editRow(ctx, 'narrow', minus(BASE_SCOPES, ['projects:read']));
    });

    it(`(${kind}) ${mode} mixed: adds the phase scopes and drops tasks:write in one request`, async () => {
      const ctx = await start(kind, mode);
      await editRow(ctx, 'mixed', [...minus(BASE_SCOPES, ['tasks:write']), ...ADDED(kind)]);
    });

    it(`(${kind}) ${mode} dated: a widening until a date, reverted at its date with no resurrection`, async () => {
      const ctx = await start(kind, mode);
      await datedRow(ctx, [...BASE_SCOPES, ...ADDED(kind)]);
    });

    it(`(${kind}) ${mode} change-request: credential.scopes adding phases:read, decided by root`, async () => {
      const ctx = await start(kind, mode);
      await changeRow(ctx, [...BASE_SCOPES, 'phases:read']);
    });
  });
});

/** Role-base scopes the key is not measured as holding, in a fixed order; non-admin first. */
function unheld(ctx: Ctx, options: { adminLast?: boolean } = {}): string[] {
  const out = sorted(minus(ctx.base, ctx.view));
  return options.adminLast ? [...out.filter((s) => !s.endsWith(':admin')), ...out.filter((s) => s.endsWith(':admin'))] : out;
}

describe.each(MODES)('E768 large edits, switch %s: no request size changes the classification', (mode) => {
  describe.each(['b', 'c'] as Kind[])('key kind (%s)', (kind) => {
    it.each([16, 17, 18, 19])(`(${kind}) ${mode} widening by %i added scopes`, async (count) => {
      const ctx = await start(kind, mode);
      const pool_ = unheld(ctx, { adminLast: true });
      if (pool_.length < count) {
        // The designed view already holds the role base: the request equals it.
        MATRIX.push({ kind, switch: mode, act: `widen+${count}`, skipped: `only ${pool_.length} unheld` });
        expect(mode).toBe('on');
        return;
      }
      await editRow(ctx, `widen+${count}`, [...ctx.view, ...pool_.slice(0, count)]);
    });

    it(`(${kind}) ${mode} the full role base`, async () => {
      const ctx = await start(kind, mode);
      await editRow(ctx, 'full-base', [...ctx.base]);
    });

    it(`(${kind}) ${mode} the role base minus one unheld scope`, async () => {
      const ctx = await start(kind, mode);
      const pool_ = unheld(ctx);
      if (pool_.length === 0) {
        MATRIX.push({ kind, switch: mode, act: 'base-minus-unheld', skipped: 'nothing unheld' });
        expect(mode).toBe('on');
        return;
      }
      await editRow(ctx, 'base-minus-unheld', minus(ctx.base, [pool_[0]]));
    });

    it(`(${kind}) ${mode} the key's own 23-scope ask, filed and decided`, async () => {
      const ctx = await start(kind, mode);
      const asks = unheld(ctx).filter((s) => !s.endsWith(':admin'));
      if (asks.length < 23) {
        MATRIX.push({ kind, switch: mode, act: 'ask23', skipped: `only ${asks.length} unheld` });
        expect(mode).toBe('on');
        return;
      }
      await askRow(ctx, 'ask23', asks.slice(0, 23));
    });

    it.each([0, 14, 16, 30])(`(${kind}) ${mode} the mixed intent (add the phase scopes, drop tasks:write) padded with %i scopes`, async (pad) => {
      const ctx = await start(kind, mode);
      const padding = sorted(minus(ctx.base, [...BASE_SCOPES, ...PHASES])).slice(0, pad);
      expect(padding).toHaveLength(pad);
      await editRow(ctx, `mixed+${pad}`, uniq([...minus(BASE_SCOPES, ['tasks:write']), ...PHASES, ...padding]));
    });
  });
});

describe.each(MODES)('E755: a role promotion never widens a key already seeded with a narrowing (switch %s)', (mode) => {
  it(`${mode}: promoting the Account from user to admin narrows what the new role adds on its seeded Main key; widening it then needs an explicit authority edit`, async () => {
    await setSwitch(mode);
    const owner = await makeAccount('user', 'e755-owner');
    const made = await registerConnector(owner, 'any');
    await appoint(owner, made.principalId, 'E755 promotion drill Main');
    const seeded = await rowOf(made.credentialId);
    expect(seeded.narrowed.length).toBeGreaterThan(0);
    await bootstrap(made);
    const before = { off: await (async () => { await setSwitch('off'); return whoamiScopes(made); })(),
      on: await (async () => { await setSwitch('on'); return whoamiScopes(made); })() };
    await setSwitch(mode);

    const promoted = await call(ROOT, 'POST', `/principals/${owner.principalId}/role`, { role: 'admin' });
    expect([promoted.status, promoted.json?.code]).toEqual([200, undefined]);
    const gained = minus(delegableScopes(scopesForRole('admin')), delegableScopes(scopesForRole('user')));
    expect(gained.length).toBeGreaterThan(0);
    const after = await rowOf(made.credentialId);
    expect(sorted(after.stored)).toEqual(sorted(seeded.stored));
    expect(sorted(after.narrowed)).toEqual(sorted([...seeded.narrowed, ...gained]));
    const audit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'credential.edit' AND resource_id = $1 AND metadata->>'seed' = 'E755'`,
      [made.credentialId])).rows;
    expect(audit).toHaveLength(1);

    // Neither mode resolves more for the token than before the promotion.
    for (const m of MODES) {
      await setSwitch(m);
      const now = await whoamiScopes(made);
      expect(minus(now, before[m])).toEqual([]);
      expect(now.filter((s) => s.endsWith(':admin'))).toEqual([]);
    }

    // Widening it to an admin scope is an explicit authority edit: refused without the step-up, applied with it.
    await setSwitch(mode);
    const target: Key = { ...made, kind: 'a', owner, ownerRole: 'admin' };
    const base = await baseOf(target);
    const view = viewOf('a', mode, after, base);
    const requested = [...view, 'tasks:admin'];
    const bare = await call(ROOT, 'PATCH', `/credentials/${made.credentialId}`, { scopes: requested });
    expect(bare.status).toBeGreaterThanOrEqual(400);
    expect(bare.json?.edit).toBeUndefined();
    await expectRow(target, after);
    const want = expected(target, mode, after, base, requested);
    expect(want.direction).toBe('widening');
    const widened = await patch(target, requested, 'widening');
    expect([widened.status, widened.json?.code, widened.json?.edit?.direction]).toEqual([200, undefined, 'widening']);
    const final = await expectRow(target, want.after);
    await setSwitch(mode);
    expect(await whoamiScopes(made)).toEqual(sorted(holdsOf('a', mode, final, base)));
    expect(await whoamiScopes(made)).toContain('tasks:admin');
  });
});

describe('E754/E768: the revert of a Main record whose key no longer derives (the appointment withdrawn), switch off', () => {
  it('(d) off: the dated revert is measured against what the key holds: its audit names that set, the added scope is narrowed, the token loses it', async () => {
    const ctx = await start('d', 'off');
    const requested = [...BASE_SCOPES, 'phases:read'];
    const want = expected(ctx.target, 'off', ctx.before, ctx.base, requested);
    expect(want.direction).toBe('widening');
    const revertAt = new Date(Date.now() + 1500).toISOString();
    const widened = await patch(ctx.target, requested, 'widening', { choice: 'until-task', revertAt });
    expect([widened.status, widened.json?.code, widened.json?.edit?.direction]).toEqual([200, undefined, 'widening']);
    const afterWiden = await expectRow(ctx.target, want.after);
    // The owner withdraws the appointment: the key is credential-sourced from now on.
    const withdrawn = await call(ctx.target.owner, 'POST', `/principals/${ctx.target.principalId}/owner-control`, {
      enabled: false, reason: 'E754 matrix: withdraw the Main before its revert',
      stepUpToken: await stepUp(ctx.target.owner, 'principal.owner_control', ctx.target.principalId),
    });
    expect([withdrawn.status, withdrawn.json?.code]).toEqual([200, undefined]);
    await sleep(Math.max(0, Date.parse(revertAt) - Date.now()) + 200);
    await setSwitch('off');
    await authorityEditExecutor.sweepReverts();
    const held = viewOf('d', 'off', afterWiden, ctx.base);
    const audit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE resource_id = $1 AND metadata->>'path' = 'revert' ORDER BY occurred_at DESC LIMIT 1`,
      [ctx.target.credentialId])).rows[0];
    expect(audit).toBeDefined();
    expect(sorted(parseJson(audit.metadata).before.scopes)).toEqual(sorted(held));
    const back = expected(ctx.target, 'off', afterWiden, ctx.base, minus(held, ['phases:read']));
    const reverted = await expectRow(ctx.target, back.after);
    expect(minus(reverted.stored, reverted.narrowed)).not.toContain('phases:read');
    MATRIX.push({ kind: 'd', switch: 'off', act: 'dated-revert-after-withdrawal', revertBefore: sorted(held).length,
      real: await expectToken(ctx.target, 'off', reverted, ctx.base) });
  });
});

/*
 * Hand-written rows. Every expected stored, narrowed and resolved list below is
 * written out by hand from the rulings, never computed by `expected()`,
 * `viewOf()` or `holdsOf()`, so an edit that changes the rule and its oracle
 * together cannot pass here. The owner is a `user` Account: its role base is
 * the 31 delegable non-admin scopes, and the key is registered with the four
 * BASE_SCOPES (tasks:read, tasks:write, projects:read, principals:read).
 */
describe('E754/E768/E755 hand-written rows (literal expected lists)', () => {
  /** The seed's narrowing of a user Account's any-transport Main key: the role base minus the four stored scopes. */
  const SEEDED_USER_KEY_NARROWING = [
    'audit:read', 'blueprints:read', 'blueprints:use', 'blueprints:write', 'directory-provisioning:write',
    'knowledge-contents:read', 'knowledge-contents:write', 'knowledge-documents:write', 'knowledge-repositories:read', 'knowledge-repositories:write',
    'metrics:read', 'personalities:read', 'personalities:write', 'phases:read', 'phases:write', 'projects:write',
    'reports:read', 'reports:write', 'services:invoke', 'services:read', 'services:write', 'skills:read', 'skills:use',
    'skills:write', 'tasks:shepherd', 'tasks:verify', 'telemetry:write',
  ];

  async function userKey(kind: 'a' | 'b' | 'c'): Promise<Key> {
    const owner = await makeAccount('user', `literal-${kind}`);
    const made = await registerConnector(owner, kind === 'b' ? 'mcp' : 'any');
    await appoint(owner, made.principalId, `E754 literal row Main (${kind})`);
    const seeded = await rowOf(made.credentialId);
    expect(sorted(seeded.stored)).toEqual(['principals:read', 'projects:read', 'tasks:read', 'tasks:write']);
    expect(sorted(seeded.narrowed)).toEqual(kind === 'b' ? [] : SEEDED_USER_KEY_NARROWING);
    if (kind === 'c') {
      await pool.query('UPDATE principal_credentials SET narrowed_scopes = $2::jsonb WHERE id = $1',
        [made.credentialId, JSON.stringify(SEEDED_USER_KEY_NARROWING.filter((s) => s !== 'phases:read'))]);
    }
    await bootstrap(made);
    return { ...made, kind, owner, ownerRole: 'user' };
  }

  it('(b) off mixed: adds phases:read and phases:write, drops tasks:write, on a never-narrowed mcp-pinned Main key', async () => {
    await setSwitch('off');
    const target = await userKey('b');
    const answer = await patch(target, ['tasks:read', 'projects:read', 'principals:read', 'phases:read', 'phases:write'], 'widening');
    expect([answer.status, answer.json?.code, answer.json?.edit?.direction]).toEqual([200, undefined, 'widening']);
    await expectRow(target, {
      stored: ['phases:read', 'phases:write', 'principals:read', 'projects:read', 'tasks:read', 'tasks:write'],
      narrowed: [
        'audit:read', 'blueprints:read', 'blueprints:use', 'blueprints:write', 'directory-provisioning:write',
        'knowledge-contents:read', 'knowledge-contents:write', 'knowledge-documents:write', 'knowledge-repositories:read', 'knowledge-repositories:write',
        'metrics:read', 'personalities:read', 'personalities:write', 'projects:write', 'reports:read', 'reports:write',
        'services:invoke', 'services:read', 'services:write', 'skills:read', 'skills:use', 'skills:write', 'tasks:shepherd', 'tasks:verify', 'tasks:write',
        'telemetry:write',
      ],
    });
    await setSwitch('off');
    expect(await whoamiScopes(target)).toEqual(['phases:read', 'phases:write', 'principals:read', 'projects:read', 'tasks:read']);
  });

  it('(c) off full base: the whole user role base on a seeded key missing phases:read', async () => {
    await setSwitch('off');
    const target = await userKey('c');
    const USER_BASE = [
      'audit:read', 'blueprints:read', 'blueprints:use', 'blueprints:write', 'directory-provisioning:write',
      'knowledge-contents:read', 'knowledge-contents:write', 'knowledge-documents:write', 'knowledge-repositories:read', 'knowledge-repositories:write',
      'metrics:read', 'personalities:read', 'personalities:write', 'phases:read', 'phases:write', 'principals:read',
      'projects:read', 'projects:write', 'reports:read', 'reports:write', 'services:invoke', 'services:read',
      'services:write', 'skills:read', 'skills:use', 'skills:write', 'tasks:read', 'tasks:shepherd', 'tasks:verify', 'tasks:write', 'telemetry:write',
    ];
    const answer = await patch(target, USER_BASE, 'widening');
    expect([answer.status, answer.json?.code, answer.json?.edit?.direction]).toEqual([200, undefined, 'widening']);
    await expectRow(target, { stored: USER_BASE, narrowed: [] });
    await setSwitch('off');
    expect(await whoamiScopes(target)).toEqual(USER_BASE);
  });

  it('(a) off re-add: narrowing tasks:write, then asking for it back, restores the seed exactly', async () => {
    await setSwitch('off');
    const target = await userKey('a');
    const narrowed = await patch(target, ['tasks:read', 'projects:read', 'principals:read'], 'narrowing');
    expect([narrowed.status, narrowed.json?.code, narrowed.json?.edit?.direction]).toEqual([200, undefined, 'narrowing']);
    await expectRow(target, {
      stored: ['principals:read', 'projects:read', 'tasks:read', 'tasks:write'],
      narrowed: [
        'audit:read', 'blueprints:read', 'blueprints:use', 'blueprints:write', 'directory-provisioning:write',
        'knowledge-contents:read', 'knowledge-contents:write', 'knowledge-documents:write', 'knowledge-repositories:read', 'knowledge-repositories:write',
        'metrics:read', 'personalities:read', 'personalities:write', 'phases:read', 'phases:write', 'projects:write',
        'reports:read', 'reports:write', 'services:invoke', 'services:read', 'services:write', 'skills:read', 'skills:use',
        'skills:write', 'tasks:shepherd', 'tasks:verify', 'tasks:write', 'telemetry:write',
      ],
    });
    await setSwitch('off');
    expect(await whoamiScopes(target)).toEqual(['principals:read', 'projects:read', 'tasks:read']);
    const readded = await patch(target, ['tasks:read', 'tasks:write', 'projects:read', 'principals:read'], 'widening');
    expect([readded.status, readded.json?.code, readded.json?.edit?.direction]).toEqual([200, undefined, 'widening']);
    await expectRow(target, {
      stored: ['principals:read', 'projects:read', 'tasks:read', 'tasks:write'],
      narrowed: SEEDED_USER_KEY_NARROWING,
    });
    await setSwitch('off');
    expect(await whoamiScopes(target)).toEqual(['principals:read', 'projects:read', 'tasks:read', 'tasks:write']);
  });

  it.each(MODES)('E755 (switch %s): promoting the Account from user to operator narrows the ten admin scopes on its seeded key', async (mode) => {
    await setSwitch(mode);
    const target = await userKey('a');
    const promoted = await call(ROOT, 'POST', `/principals/${target.owner.principalId}/role`, { role: 'operator' });
    expect([promoted.status, promoted.json?.code]).toEqual([200, undefined]);
    await expectRow(target, {
      stored: ['principals:read', 'projects:read', 'tasks:read', 'tasks:write'],
      narrowed: [
        'audit:read', 'blueprints:admin', 'blueprints:read', 'blueprints:use', 'blueprints:write',
        'directory-provisioning:write', 'knowledge-contents:read', 'knowledge-contents:write', 'knowledge-documents:write',
        'knowledge-repositories:admin', 'knowledge-repositories:read', 'knowledge-repositories:write', 'metrics:read',
        'personalities:admin', 'personalities:read', 'personalities:write', 'phases:admin', 'phases:read', 'phases:write',
        'principals:admin', 'projects:admin', 'projects:write', 'reports:admin', 'reports:read', 'reports:write',
        'services:admin', 'services:invoke', 'services:read', 'services:write', 'skills:admin', 'skills:read',
        'skills:use', 'skills:write', 'tasks:admin', 'tasks:shepherd', 'tasks:verify', 'telemetry:write',
      ],
    });
    for (const m of MODES) {
      await setSwitch(m);
      expect([m, await whoamiScopes(target)]).toEqual([m, ['principals:read', 'projects:read', 'tasks:read', 'tasks:write']]);
    }
  });
});
