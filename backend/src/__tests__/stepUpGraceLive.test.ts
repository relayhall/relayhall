/**
 * W95 — THE STEP-UP GRACE WINDOW AND BATCH APPROVAL, measured against a REAL
 * PostgreSQL (card 0ea090b2; design v1.4 section 6 "Backend live"; owner
 * ruling E988: approve only, no key-scope changes in grace, environment
 * switches default off, a batch holds classes L and B).
 *
 * Everything runs through the PRODUCTION `/auth` router and the PRODUCTION
 * protected routes over real rows: change requests are filed on the session
 * door, the decider signs in with her own password through
 * `POST /auth/step-up`, a grace or batch token is minted by the same route,
 * and `POST /approvals/:id/approve` spends it inside the decide transaction.
 *
 *   (G) grace: the window counts 120 s from the sign-in itself, computed in
 *       SQL; another session, another device key, a break-glass JWT and a
 *       bearer get nothing; only the listed targets (and task.archive only off
 *       Review and Lease) are offered; a request filed after the sign-in is
 *       refused; deny is refused (Q1 B); a request changed after it was shown
 *       is refused 409 with the token unspent; grace, batch and hand-off rows
 *       never anchor; the CLI hand-off spends only interactive tokens; the
 *       hand-off sweeper is never blocked by a grace row.
 *   (B) batch: ten requests with one sign-in; eleven, duplicates, a hash
 *       mismatch, a missing manifest and an H item are refused before any
 *       sign-in; an item changed mid-batch is refused while the rest approve.
 *   (S) the switches: off refuses the mint and the spend of a token already
 *       minted; the methods route is byte-identical without grace.
 *
 * DESTRUCTIVE: writes principals, credentials, login sessions, projects,
 * phases, tasks, approvals, step-up tokens, hand-offs and audit rows. It
 * refuses any deployment database and any non-local host, and FAILS - never
 * skips - without a disposable one (`npm run test:step-up-grace`).
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the step-up grace window and batch approval are measured on stored '
    + 'step-up, approval and audit rows, so this suite never skips. Load database/init.sql into a disposable database, '
    + 'run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The step-up grace suite refuses a non-disposable database target');
}

const JWT_SECRET = crypto.randomBytes(32).toString('hex');
Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET,
  RELAYHALL_STEP_UP_GRACE: 'on', RELAYHALL_APPROVAL_BATCH: 'on',
  // Many requests per filer: the per-requester quota is not what is measured here.
  RELAYHALL_APPROVAL_QUOTA_PENDING: '1000000', RELAYHALL_APPROVAL_QUOTA_DAILY: '1000000',
});

const express = require('express');
const jwt = require('jsonwebtoken');
const { pool } = require('../db/connection');
const authRouter = require('../routes/auth').default;
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { accountPasswordService } = require('../services/AccountPasswordService');
const { principalService } = require('../services/PrincipalService');
const { cliHandoffService } = require('../services/CliHandoffService');
const { manifestHashOf } = require('../utils/stepUpGrace');

jest.setTimeout(240_000);

const PASSWORD = 'grace window drill passphrase';
const REASON = 'Step-up grace drill: the run needs this change to finish its handover.';
const SYSTEM_ACTOR = { principalId: null, handle: 'step-up-grace-suite', authMethod: 'system' };
const tag = (): string => crypto.randomBytes(5).toString('hex');

let server: http.Server;
let origin = '';

interface Caller { label: string; principalId: string; handle: string; headers: Record<string, string> }
interface Answer { status: number; json: any }

async function call(who: { headers: Record<string, string> }, method: string, routePath: string, body?: unknown,
  extra: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'step-up-grace-suite', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json };
}

async function makeAccount(role: string, label: string): Promise<{ id: string; handle: string }> {
  const handle = `grace-${label}-${tag()}`;
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role]);
  return { id: String(result.rows[0].id), handle };
}

async function sessionOf(account: { id: string; handle: string }, label: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId: account.id });
  return { label, principalId: account.id, handle: account.handle, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

let OWNER: Caller;
let DECIDER_ACCOUNT: { id: string; handle: string };

/** A fresh stored session of the decider: each test owns its anchors. */
const decider = (label = 'decider'): Promise<Caller> => sessionOf(DECIDER_ACCOUNT, label);

async function project(): Promise<string> {
  const created = await call(OWNER, 'POST', '/projects', { name: `grace project ${tag()}` });
  expect(created.status).toBe(201);
  return String(created.json.project.id);
}
async function phase(projectId: string): Promise<string> {
  const created = await call(OWNER, 'POST', '/phases', { projectId, name: `grace phase ${tag()}`, goal: 'the first goal' });
  expect(created.status).toBe(201);
  return String(created.json.phase.id);
}
async function task(projectId: string): Promise<string> {
  const created = await call(OWNER, 'POST', '/tasks', { title: `grace task ${tag()}`, description: 'grace drill', status: 'todo', project: projectId });
  expect(created.status).toBe(201);
  return String(created.json.task.id);
}

async function file(body: Record<string, unknown>): Promise<string> {
  const answered = await call(OWNER, 'POST', '/approvals/requests', { reason: REASON, ...body });
  if (answered.status !== 202) throw new Error(`filing answered ${answered.status}: ${JSON.stringify(answered.json)}`);
  return String(answered.json.approval.id);
}

let PROJECT = '';
/** A pending phase.goal request (class L). */
async function goalRequest(goal = `goal ${tag()}`): Promise<{ id: string; phaseId: string }> {
  const phaseId = await phase(PROJECT);
  return { id: await file({ targetType: 'phase.goal', targetId: phaseId, change: { goal } }), phaseId };
}

/** The decider signs in with her password for an approval.decide act: the interactive anchor. */
async function signIn(who: Caller, extra: Record<string, string> = {}): Promise<{ token: string; tokenId: string }> {
  const target = crypto.randomUUID();
  const answer = await call(who, 'POST', '/auth/step-up', { password: PASSWORD, action: 'approval.decide', targetId: target }, extra);
  expect(answer.status).toBe(200);
  const row = await pool.query(
    `SELECT id::text AS id FROM step_up_tokens WHERE principal_id = $1 AND action = 'approval.decide' AND target_id = $2`,
    [who.principalId, target]);
  return { token: answer.json.stepUpToken, tokenId: String(row.rows[0].id) };
}

/**
 * The board's offer for one approval, from the item read (`GET /approvals/:id`, no list ceiling, so a
 * database that drill runs have filled still answers). Where the hub list carries the same item, its
 * offer must be identical: the hub and the item read compute one digest from one stored row.
 */
async function offerOf(who: Caller, approvalId: string): Promise<any> {
  const item = await call(who, 'GET', `/approvals/${approvalId}`);
  expect(item.status).toBe(200);
  const offer = item.json.stepUpOffer ?? null;
  const hub = await call(who, 'GET', '/approvals?view=hub&status=pending');
  expect(hub.status).toBe(200);
  const listed = hub.json.approvals.find((entry: any) => String(entry.id) === approvalId);
  if (listed) expect(listed.stepUpOffer ?? null).toEqual(offer);
  return offer;
}

async function grace(who: Caller, approvalId: string, digest?: string, extra: Record<string, string> = {}): Promise<Answer> {
  const decisionDigest = digest ?? (await offerOf(who, approvalId))?.decisionDigest;
  return call(who, 'POST', '/auth/step-up', { method: 'grace', action: 'approval.decide', targetId: approvalId, decisionDigest }, extra);
}

const approve = (who: Caller, approvalId: string, stepUpToken: string, body: Record<string, unknown> = {}): Promise<Answer> =>
  call(who, 'POST', `/approvals/${approvalId}/approve`, { stepUpToken, ...body });

async function tokenRow(tokenValue: string): Promise<any> {
  const hash = crypto.createHash('sha256').update(tokenValue).digest('hex');
  return (await pool.query(
    `SELECT *, (expires_at = authenticated_at + interval '120 seconds') AS ends_at_window FROM step_up_tokens WHERE token_hash = $1`,
    [hash])).rows[0];
}

async function approvalStatus(id: string): Promise<string> {
  return String((await pool.query('SELECT status FROM approvals WHERE id = $1', [id])).rows[0].status);
}

/** A change row of any target type, stored as filed rows are, for the class checks only (never decided). */
async function storedChange(targetType: string): Promise<string> {
  const result = await pool.query(
    `WITH a AS (
       INSERT INTO approvals (kind, status, requester_principal_id, session_evidence, target_type, target_id, change_spec, reason,
                              requested_scopes, requested_rules, pending_expires_at, requested_at)
       VALUES ('change', 'pending', $1::uuid, '{"kind":"step-up-grace-suite"}'::jsonb, $2, $3, $4::jsonb, $5, '[]'::jsonb, '[]'::jsonb,
               now() + interval '1 day', now() - interval '1 hour')
       RETURNING id, target_type, target_id)
     INSERT INTO approval_change_objects (approval_id, ordinal, target_type, object_id, requester_account_id)
     SELECT id, 0, target_type, target_id, $1::uuid FROM a RETURNING approval_id`,
    [OWNER.principalId, targetType, crypto.randomUUID(), JSON.stringify({ type: targetType, before: {}, requested: {} }), REASON]);
  return String(result.rows[0].approval_id);
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use('/auth', authRouter);
  registerProtectedRoutes((mount: string, ...handlers: any[]) => app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers));
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  OWNER = await sessionOf(await makeAccount('user', 'owner'), 'owner');
  DECIDER_ACCOUNT = await makeAccount('operator', 'decider');
  await accountPasswordService.set(DECIDER_ACCOUNT.id, PASSWORD, SYSTEM_ACTOR);
  PROJECT = await project();
});

afterEach(() => {
  process.env.RELAYHALL_STEP_UP_GRACE = 'on';
  process.env.RELAYHALL_APPROVAL_BATCH = 'on';
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  // The suite's own requests that are still pending are lapsed on the way out, so a later suite on
  // the same job database (ci-full live_gates) never finds an administrator's Decision count filled
  // by this run's leftovers. Only this run's requester is touched.
  if (OWNER) {
    await pool.query(
      `UPDATE approval_change_objects SET pending = FALSE
        WHERE pending AND approval_id IN (SELECT id FROM approvals WHERE requester_principal_id = $1 AND status = 'pending')`,
      [OWNER.principalId]).catch(() => undefined);
    await pool.query(
      `UPDATE approvals SET status = 'lapsed', lapse_reason = 'step-up grace suite teardown', updated_at = now()
        WHERE requester_principal_id = $1 AND status = 'pending'`, [OWNER.principalId]);
    const left = await pool.query(
      `SELECT count(*)::int AS n FROM approvals WHERE requester_principal_id = $1 AND status = 'pending'`, [OWNER.principalId]);
    expect(left.rows[0].n).toBe(0);
  }
  await pool.end();
});

// ─────────────────────────────── (G) grace ───────────────────────────────────

export const G_APPROVE = 'G grace approves a phase.goal filed before the sign-in, records provenance, and ends 120 s after the sign-in';
export const G_LAG_121 = 'G an anchor whose sign-in is 121 s back is refused window_passed although it was minted a second ago';
export const G_LAG_119 = 'G an anchor whose sign-in is 119 s back mints, and the token expires at authenticated_at + 120 s';
export const G_SESSION = 'G another stored session of the same Account has no anchor';
export const G_DEVICE = 'G another device key is refused device_changed and the ordinary sign-in still works';
export const G_JWT_BEARER = 'G a break-glass JWT and a bearer credential receive no grace';
export const G_NOT_LISTED = 'G task.roles, both default Verifiers, a grant and every H target are refused grace';
export const G_ARCHIVE_REVIEW = 'G task.archive is offered grace off Review and Lease, and refused in Review or under a live Lease';
export const G_FILED_AFTER = 'G a request filed after the sign-in is refused filed_after_sign_in';
export const G_DENY = 'G a grace token cannot deny (approve only): STEP_UP_REQUIRED, token unspent, request pending';
export const G_DIGEST = 'G a request changed after it was shown is refused 409 APPROVAL_CHANGED_SINCE_SHOWN, token unspent, request pending';
export const G_EDIT = 'G a grace token approves only as shown: an edit in the body is refused and the token stays unspent';
export const G_NO_CHAIN_GRACE = 'G a grace row never anchors, so grace never chains';
export const G_NO_CHAIN_BATCH = 'G a batch row never anchors';
export const G_NO_CHAIN_HANDOFF = 'G an interactive row bound to a CLI hand-off never anchors';
export const G_HANDOFF = 'G the CLI hand-off spends an interactive oidc token but refuses a grace or batch token';
export const G_SWEEPER = 'G the hand-off sweeper deletes its tokens with grace rows naming them present';
export const G_CLASS_AT_CONSUME = 'G a grace token for a task.archive is refused at the spend once the Task went to Review';

describe('(G) grace for approving listed requests', () => {
  test(G_APPROVE, async () => {
    const who = await decider();
    const request = await goalRequest('the agreed outcome');
    const anchor = await signIn(who);
    const offer = await offerOf(who, request.id);
    expect(offer).toMatchObject({ class: 'L', grace: true, batch: true, verifierFlags: [] });
    const minted = await grace(who, request.id, offer.decisionDigest);
    expect(minted.status).toBe(200);
    expect(minted.json).toMatchObject({ success: true, provenance: 'grace' });
    const row = await tokenRow(minted.json.stepUpToken);
    expect({
      provenance: row.provenance, source: row.source_token_id, endsAtWindow: row.ends_at_window, digest: row.shown_digest,
    }).toEqual({ provenance: 'grace', source: anchor.tokenId, endsAtWindow: true, digest: offer.decisionDigest });
    const approved = await approve(who, request.id, minted.json.stepUpToken);
    expect(approved.status).toBe(200);
    expect((await pool.query('SELECT goal FROM phases WHERE id = $1', [request.phaseId])).rows[0].goal).toBe('the agreed outcome');
    const decided = (await pool.query('SELECT decision_step_up FROM approvals WHERE id = $1', [request.id])).rows[0].decision_step_up;
    expect(decided).toMatchObject({ provenance: 'grace', sourceTokenId: anchor.tokenId });
    const audit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'auth.step_up.mint' AND metadata->>'token_id' = $1`, [row.id])).rows[0];
    expect(audit.metadata).toMatchObject({ provenance: 'grace', source_token_id: anchor.tokenId, target_id: request.id });
  });

  test(G_LAG_121, async () => {
    const who = await decider();
    const request = await goalRequest();
    const anchor = await signIn(who);
    // The SSO proof landed 121 s before this collect: the anchor counts from the sign-in.
    await pool.query("UPDATE step_up_tokens SET authenticated_at = now() - interval '121 seconds' WHERE id = $1", [anchor.tokenId]);
    await pool.query("UPDATE approvals SET requested_at = now() - interval '1 hour' WHERE id = $1", [request.id]);
    const minted = await grace(who, request.id);
    expect({ status: minted.status, reason: minted.json?.reason }).toEqual({ status: 403, reason: 'window_passed' });
  });

  test(G_LAG_119, async () => {
    const who = await decider();
    const request = await goalRequest();
    const anchor = await signIn(who);
    await pool.query("UPDATE approvals SET requested_at = now() - interval '1 hour' WHERE id = $1", [request.id]);
    // The hub read comes first: only the one mint request runs inside the last second of the window.
    const digest = (await offerOf(who, request.id)).decisionDigest;
    await pool.query("UPDATE step_up_tokens SET authenticated_at = now() - interval '119 seconds' WHERE id = $1", [anchor.tokenId]);
    const minted = await grace(who, request.id, digest);
    expect(minted.status).toBe(200);
    const row = await tokenRow(minted.json.stepUpToken);
    expect(row.ends_at_window).toBe(true);
    const lag = await pool.query('SELECT extract(epoch FROM (expires_at - now())) AS left FROM step_up_tokens WHERE id = $1', [row.id]);
    expect(Number(lag.rows[0].left)).toBeLessThan(5);
  });

  test(G_SESSION, async () => {
    const who = await decider('first');
    const other = await decider('second');
    const request = await goalRequest();
    await signIn(who);
    const minted = await grace(other, request.id);
    expect({ status: minted.status, reason: minted.json?.reason }).toEqual({ status: 403, reason: 'no_anchor' });
  });

  test(G_DEVICE, async () => {
    const who = await decider();
    const request = await goalRequest();
    await signIn(who);
    const minted = await grace(who, request.id, undefined, { 'User-Agent': 'another-device' });
    expect({ status: minted.status, reason: minted.json?.reason }).toEqual({ status: 403, reason: 'device_changed' });
    const ordinary = await call(who, 'POST', '/auth/step-up', { password: PASSWORD, action: 'approval.decide', targetId: request.id },
      { 'User-Agent': 'another-device' });
    expect(ordinary.status).toBe(200);
  });

  test(G_JWT_BEARER, async () => {
    const who = await decider();
    const request = await goalRequest();
    await signIn(who);
    const digest = (await offerOf(who, request.id)).decisionDigest;
    const token = jwt.sign({ userId: DECIDER_ACCOUNT.handle, principalId: DECIDER_ACCOUNT.id }, JWT_SECRET, { expiresIn: '1h' });
    const viaJwt = await call({ headers: { Authorization: `Bearer ${token}` } }, 'POST', '/auth/step-up',
      { method: 'grace', action: 'approval.decide', targetId: request.id, decisionDigest: digest });
    expect(viaJwt.status === 200 || viaJwt.json?.stepUpToken !== undefined).toBe(false);
    if (viaJwt.status === 403) expect(viaJwt.json.reason).toBe('no_anchor');
    const connector = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', $2, 'grace drill connector', $3::jsonb) RETURNING id`,
      [`grace-connector-${tag()}`, DECIDER_ACCOUNT.id, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
    const issued = await principalService.issueCredential({
      principalId: String(connector.rows[0].id), scopes: ['tasks:read'], label: `grace-${tag()}`, transport: 'any',
    });
    const viaBearer = await call({ headers: { Authorization: `Bearer ${issued.fullKey}` } }, 'POST', '/auth/step-up',
      { method: 'grace', action: 'approval.decide', targetId: request.id, decisionDigest: digest });
    expect(viaBearer.status).toBe(401);
  });

  test(G_NOT_LISTED, async () => {
    const who = await decider();
    const types = ['task.roles', 'project.default_verifier', 'phase.default_verifier', 'credential.scopes', 'credential.issue',
      'service.lifecycle', 'task.delete', 'warrant.create', 'grant.revoke', 'knowledge.note_erase', 'charter.revision',
      'knowledge.repository_detach', 'gateway.venue_bind', 'skill.lifecycle', 'group.steward', 'identity.terminate'];
    const ids = [];
    for (const type of types) ids.push(await storedChange(type));
    await signIn(who);
    const refused: Array<[string, number, string | undefined]> = [];
    for (let i = 0; i < ids.length; i += 1) {
      const answer = await grace(who, ids[i], crypto.createHash('sha256').update(ids[i]).digest('hex'));
      refused.push([types[i], answer.status, answer.json?.reason]);
    }
    expect(refused).toEqual(types.map((type) => [type, 403, 'target_not_listed']));
  });

  test(G_ARCHIVE_REVIEW, async () => {
    const who = await decider();
    const plain = await task(PROJECT);
    const inReview = await task(PROJECT);
    const leased = await task(PROJECT);
    const ids: Record<string, string> = {};
    for (const [name, id] of Object.entries({ plain, inReview, leased })) {
      ids[name] = await file({ targetType: 'task.archive', targetId: id, change: { operation: 'archive' } });
    }
    await pool.query("UPDATE tasks SET status = 'review' WHERE id = $1", [inReview]);
    await pool.query(
      `INSERT INTO task_execution_leases (task_id, resource_key, harness, status, claimed_task_updated_at, expires_at)
       VALUES ($1, $2, 'hermes', 'active', now(), now() + interval '1 hour')`, [leased, `grace-lease-${tag()}`]);
    await signIn(who);
    expect((await offerOf(who, ids.plain))?.class).toBe('L');
    expect((await offerOf(who, ids.inReview))?.class).toBe('B');
    expect((await offerOf(who, ids.leased))?.class).toBe('B');
    const answers = [];
    for (const name of ['plain', 'inReview', 'leased']) {
      const answer = await grace(who, ids[name]);
      answers.push([name, answer.status, answer.json?.reason ?? null]);
    }
    expect(answers).toEqual([['plain', 200, null], ['inReview', 403, 'target_not_listed'], ['leased', 403, 'target_not_listed']]);
  });

  test(G_CLASS_AT_CONSUME, async () => {
    const who = await decider();
    const target = await task(PROJECT);
    const id = await file({ targetType: 'task.archive', targetId: target, change: { operation: 'archive' } });
    await signIn(who);
    const minted = await grace(who, id);
    expect(minted.status).toBe(200);
    await pool.query("UPDATE tasks SET status = 'review' WHERE id = $1", [target]);
    const spent = await approve(who, id, minted.json.stepUpToken);
    expect([spent.status, spent.json?.code, (await tokenRow(minted.json.stepUpToken)).consumed_at, await approvalStatus(id)])
      .toEqual([403, 'STEP_UP_REQUIRED', null, 'pending']);
  });

  test(G_FILED_AFTER, async () => {
    const who = await decider();
    await signIn(who);
    const request = await goalRequest();
    const minted = await grace(who, request.id);
    expect({ status: minted.status, reason: minted.json?.reason }).toEqual({ status: 403, reason: 'filed_after_sign_in' });
  });

  test(G_DENY, async () => {
    const who = await decider();
    const request = await goalRequest();
    await signIn(who);
    const minted = await grace(who, request.id);
    expect(minted.status).toBe(200);
    const denied = await call(who, 'POST', `/approvals/${request.id}/deny`, { stepUpToken: minted.json.stepUpToken, reason: 'no' });
    expect([denied.status, denied.json?.code, (await tokenRow(minted.json.stepUpToken)).consumed_at, await approvalStatus(request.id)])
      .toEqual([403, 'STEP_UP_REQUIRED', null, 'pending']);
  });

  test(G_DIGEST, async () => {
    const who = await decider();
    const request = await goalRequest();
    await signIn(who);
    const minted = await grace(who, request.id);
    expect(minted.status).toBe(200);
    await pool.query("UPDATE approvals SET updated_at = now() + interval '1 second' WHERE id = $1", [request.id]);
    const spent = await approve(who, request.id, minted.json.stepUpToken);
    expect([spent.status, spent.json?.code, (await tokenRow(minted.json.stepUpToken)).consumed_at, await approvalStatus(request.id)])
      .toEqual([409, 'APPROVAL_CHANGED_SINCE_SHOWN', null, 'pending']);
  });

  test(G_EDIT, async () => {
    const who = await decider();
    const request = await goalRequest();
    await signIn(who);
    const minted = await grace(who, request.id);
    expect(minted.status).toBe(200);
    const spent = await approve(who, request.id, minted.json.stepUpToken, { editedChange: { goal: 'something else' } });
    expect([spent.status, spent.json?.code, (await tokenRow(minted.json.stepUpToken)).consumed_at, await approvalStatus(request.id)])
      .toEqual([403, 'STEP_UP_REQUIRED', null, 'pending']);
  });

  /** The only approval.decide row of a fresh session is one of `shape`; grace finds no anchor. */
  async function onlyRowIs(shape: 'grace' | 'batch' | 'handoff'): Promise<string> {
    const request = await goalRequest();
    const who = await decider(`no-chain-${shape}`);
    const sessionId = String((await pool.query(
      `SELECT id::text AS id FROM auth_sessions WHERE principal_id = $1 ORDER BY created_at DESC LIMIT 1`, [who.principalId])).rows[0].id);
    const deviceKey = crypto.createHash('sha256').update(`127.0.0.1\nstep-up-grace-suite`).digest('hex');
    const params = [crypto.createHash('sha256').update(crypto.randomBytes(16)).digest('hex'), who.principalId, sessionId, deviceKey,
      crypto.createHash('sha256').update('shown').digest('hex')];
    if (shape === 'handoff') {
      // An interactive approval.decide row bound to a CLI hand-off.
      const handoff = await insertHandoff('closed');
      await pool.query(
        `INSERT INTO step_up_tokens (token_hash, principal_id, action, target_id, method, expires_at, provenance,
                                     authenticated_at, session_id, device_key, handoff_id)
         VALUES ($1, $2, 'approval.decide', 'x', 'oidc', now() + interval '5 minutes', 'interactive', now(), $3::uuid, $4, $5::uuid)`,
        [...params.slice(0, 4), handoff]);
    } else {
      await pool.query(
        `INSERT INTO step_up_tokens (token_hash, principal_id, action, target_id, method, expires_at, provenance,
                                     authenticated_at, session_id, device_key, shown_digest, source_token_id)
         VALUES ($1, $2, 'approval.decide', 'x', 'password', now() + interval '5 minutes', $6, now(), $3::uuid, $4, $5,
                 CASE WHEN $6 = 'grace' THEN gen_random_uuid() ELSE NULL END)`,
        [...params, shape]);
    }
    const answer = await grace(who, request.id);
    return `${answer.status}:${answer.json?.reason}`;
  }

  test(G_NO_CHAIN_GRACE, async () => { expect(await onlyRowIs('grace')).toBe('403:no_anchor'); });
  test(G_NO_CHAIN_BATCH, async () => { expect(await onlyRowIs('batch')).toBe('403:no_anchor'); });
  test(G_NO_CHAIN_HANDOFF, async () => { expect(await onlyRowIs('handoff')).toBe('403:no_anchor'); });

  test(G_HANDOFF, async () => {
    const approvalTarget = crypto.randomUUID();
    const outcomes: string[] = [];
    for (const provenance of ['interactive', 'grace', 'batch']) {
      const handoffId = await insertHandoff('approved', approvalTarget);
      const row = (await pool.query('SELECT * FROM cli_handoffs WHERE id = $1', [handoffId])).rows[0];
      const value = `rhsu_${crypto.randomBytes(24).toString('base64url')}`;
      await pool.query(
        `INSERT INTO step_up_tokens (token_hash, principal_id, action, target_id, method, expires_at, provenance,
                                     authenticated_at, shown_digest, source_token_id)
         VALUES ($1, $2, 'approval.decide', $3, 'oidc', now() + interval '5 minutes', $4,
                 CASE WHEN $4 = 'interactive' THEN NULL ELSE now() END,
                 CASE WHEN $4 = 'interactive' THEN NULL ELSE repeat('a', 64) END,
                 CASE WHEN $4 = 'grace' THEN gen_random_uuid() ELSE NULL END)`,
        [crypto.createHash('sha256').update(value).digest('hex'), DECIDER_ACCOUNT.id, approvalTarget, provenance]);
      const sessionId = String((await pool.query(
        'SELECT id::text AS id FROM auth_sessions WHERE principal_id = $1 ORDER BY created_at DESC LIMIT 1', [DECIDER_ACCOUNT.id])).rows[0].id);
      const outcome = await cliHandoffService.approve({
        row, approver: { principalId: DECIDER_ACCOUNT.id, handle: DECIDER_ACCOUNT.handle, sessionId },
        finalBody: null, stepUpToken: value, passwordVerified: false,
      }).then(() => 'approved', (e: any) => String(e?.code ?? e?.message));
      outcomes.push(`${provenance}:${outcome === 'STEP_UP_REQUIRED' ? 'STEP_UP_REQUIRED' : 'spent'}`);
    }
    expect(outcomes).toEqual(['interactive:spent', 'grace:STEP_UP_REQUIRED', 'batch:STEP_UP_REQUIRED']);
  });

  test(G_SWEEPER, async () => {
    const handoffId = await insertHandoff('closed');
    await pool.query("UPDATE cli_handoffs SET closed_at = now() - interval '25 hours' WHERE id = $1", [handoffId]);
    const sourceHash = crypto.createHash('sha256').update(crypto.randomBytes(16)).digest('hex');
    const source = await pool.query(
      `INSERT INTO step_up_tokens (token_hash, principal_id, action, target_id, method, expires_at, consumed_at, handoff_id)
       VALUES ($1, $2, 'approval.decide', 'x', 'oidc', now() - interval '1 hour', now() - interval '2 hours', $3) RETURNING id`,
      [sourceHash, DECIDER_ACCOUNT.id, handoffId]);
    await pool.query(
      `INSERT INTO step_up_tokens (token_hash, principal_id, action, target_id, method, expires_at, provenance,
                                   authenticated_at, shown_digest, source_token_id)
       VALUES ($1, $2, 'approval.decide', 'y', 'oidc', now() + interval '1 minute', 'grace', now(), repeat('b', 64), $3)`,
      [crypto.createHash('sha256').update(crypto.randomBytes(16)).digest('hex'), DECIDER_ACCOUNT.id, source.rows[0].id]);
    await cliHandoffService.sweep();
    expect([
      (await pool.query('SELECT 1 FROM step_up_tokens WHERE id = $1', [source.rows[0].id])).rows.length,
      (await pool.query('SELECT 1 FROM cli_handoffs WHERE id = $1', [handoffId])).rows.length,
      (await pool.query('SELECT 1 FROM step_up_tokens WHERE source_token_id = $1', [source.rows[0].id])).rows.length,
    ]).toEqual([0, 0, 1]);
  });
});

let HANDOFF_CREDENTIAL: { principalId: string; credentialId: string } | null = null;
/** A CLI hand-off row of the decider, for an `approval.decide` act. */
async function insertHandoff(state: 'approved' | 'closed', target = crypto.randomUUID()): Promise<string> {
  if (!HANDOFF_CREDENTIAL) {
    const connector = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', $2, 'grace drill hand-off connector', $3::jsonb) RETURNING id`,
      [`grace-handoff-${tag()}`, DECIDER_ACCOUNT.id, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
    const issued = await principalService.issueCredential({
      principalId: String(connector.rows[0].id), scopes: ['tasks:read'], label: `grace-handoff-${tag()}`, transport: 'any',
    });
    HANDOFF_CREDENTIAL = { principalId: String(connector.rows[0].id), credentialId: String(issued.credentialId) };
  }
  const result = await pool.query(
    `INSERT INTO cli_handoffs (kind, registry_act, method, route, body, body_sha256, action, target_id, code_challenge,
                               pairing_phrase_sha256, requested_by_principal_id, requested_by_credential_id, requester_account_id,
                               state, closed_at, expires_at)
     VALUES ('act', 'approval.approve', 'POST', $1, '{}'::jsonb, repeat('c', 64), 'approval.decide', $2, repeat('d', 43),
             repeat('e', 64), $3::uuid, $4::uuid, $5::uuid, $6::text, CASE WHEN $6::text = 'closed' THEN now() ELSE NULL END,
             now() + interval '5 minutes')
     RETURNING id`,
    [`/approvals/${target}/approve`, target, HANDOFF_CREDENTIAL.principalId, HANDOFF_CREDENTIAL.credentialId, DECIDER_ACCOUNT.id,
      state === 'approved' ? 'pending' : 'closed']);
  return String(result.rows[0].id);
}

// ─────────────────────────────── (B) batch ───────────────────────────────────

export const B_TEN = 'B ten requests are approved with one sign-in, each spending its own batch token';
export const B_REFUSED_BEFORE = 'B eleven items, a duplicate, a hash mismatch, a missing manifest and an H item are refused before any sign-in';
export const B_CHANGED = 'B one item changed after the sign-in is refused 409 and stays pending; the others are approved';
export const B_NO_DENY = 'B a batch token cannot deny';

async function manifestOf(who: Caller, ids: string[]): Promise<Array<{ approvalId: string; decisionDigest: string }>> {
  const out = [];
  for (const id of ids) out.push({ approvalId: id, decisionDigest: (await offerOf(who, id)).decisionDigest });
  return out;
}

async function batchSignIn(who: Caller, manifest: Array<{ approvalId: string; decisionDigest: string }>, targetId = manifestHashOf(manifest)):
  Promise<Answer> {
  return call(who, 'POST', '/auth/step-up', { password: PASSWORD, action: 'approval.decide_batch', targetId, manifest });
}

describe('(B) approve selected with one sign-in', () => {
  test(B_TEN, async () => {
    const who = await decider();
    const ids = [];
    for (let i = 0; i < 9; i += 1) ids.push((await goalRequest(`batch goal ${i}`)).id);
    const roles = await file({ targetType: 'task.roles', targetId: await task(PROJECT), change: { verifierPrincipalId: OWNER.principalId } });
    ids.push(roles);
    expect((await offerOf(who, roles))).toMatchObject({ class: 'B', grace: false, batch: true, verifierFlags: ['requester_as_verifier'] });
    const manifest = await manifestOf(who, ids);
    const signed = await batchSignIn(who, manifest);
    expect(signed.status).toBe(200);
    expect(signed.json.batch).toHaveLength(10);
    const statuses = [];
    for (const item of signed.json.batch) {
      const answer = await approve(who, item.approvalId, item.stepUpToken);
      statuses.push(answer.status);
    }
    expect(statuses).toEqual(Array(10).fill(200));
    const rows = await pool.query(
      `SELECT count(*)::int AS n FROM step_up_tokens WHERE principal_id = $1 AND provenance = 'batch' AND target_id = ANY($2::text[]) AND consumed_at IS NOT NULL`,
      [who.principalId, ids]);
    expect(rows.rows[0].n).toBe(10);
  });

  test(B_REFUSED_BEFORE, async () => {
    const who = await decider();
    const ids = [];
    for (let i = 0; i < 11; i += 1) ids.push((await goalRequest()).id);
    const manifest = await manifestOf(who, ids);
    const eleven = await batchSignIn(who, manifest);
    const duplicate = await batchSignIn(who, [manifest[0], manifest[0]]);
    const mismatch = await batchSignIn(who, manifest.slice(0, 2), manifestHashOf(manifest.slice(0, 3)));
    const missing = await call(who, 'POST', '/auth/step-up',
      { password: PASSWORD, action: 'approval.decide_batch', targetId: manifestHashOf(manifest.slice(0, 2)) });
    const credential = await storedChange('credential.issue');
    const withH = [manifest[0], { approvalId: credential, decisionDigest: (await offerOf(who, credential)).decisionDigest }];
    const hItem = await batchSignIn(who, withH);
    expect([eleven, duplicate, mismatch, missing, hItem].map((a) => [a.status, a.json?.code])).toEqual([
      [422, 'APPROVAL_BATCH_TOO_LARGE'], [400, 'APPROVAL_BATCH_INVALID'], [409, 'STEP_UP_BATCH_MANIFEST_MISMATCH'],
      [400, 'STEP_UP_BATCH_MANIFEST_REQUIRED'], [422, 'APPROVAL_BATCH_ITEM_INELIGIBLE'],
    ]);
    const minted = await pool.query(
      `SELECT count(*)::int AS n FROM step_up_tokens WHERE principal_id = $1 AND provenance = 'batch' AND target_id = ANY($2::text[])`,
      [who.principalId, [...ids, credential]]);
    expect(minted.rows[0].n).toBe(0);
  });

  test(B_CHANGED, async () => {
    const who = await decider();
    const ids = [];
    for (let i = 0; i < 3; i += 1) ids.push((await goalRequest()).id);
    const signed = await batchSignIn(who, await manifestOf(who, ids));
    expect(signed.status).toBe(200);
    await pool.query("UPDATE approvals SET updated_at = now() + interval '1 second' WHERE id = $1", [ids[1]]);
    const outcomes = [];
    for (const item of signed.json.batch) {
      const answer = await approve(who, item.approvalId, item.stepUpToken);
      outcomes.push([answer.status, answer.json?.code ?? null]);
    }
    expect(outcomes).toEqual([[200, null], [409, 'APPROVAL_CHANGED_SINCE_SHOWN'], [200, null]]);
    expect(await approvalStatus(ids[1])).toBe('pending');
  });

  test(B_NO_DENY, async () => {
    const who = await decider();
    const request = await goalRequest();
    const signed = await batchSignIn(who, await manifestOf(who, [request.id]));
    expect(signed.status).toBe(200);
    const denied = await call(who, 'POST', `/approvals/${request.id}/deny`, { stepUpToken: signed.json.batch[0].stepUpToken });
    expect([denied.status, denied.json?.code, await approvalStatus(request.id)]).toEqual([403, 'STEP_UP_REQUIRED', 'pending']);
  });
});

// ──────────────────────── (P) the spend re-checks its row ─────────────────────

export const P_SESSION = 'P a grace token minted in one session is refused when spent from another session of the same Account';
export const P_DEVICE = 'P a grace token is refused when spent from another device key in its own session';
export const P_BATCH_CLASS = 'P a batch token row for a class H request is refused at the spend, token unspent';
export const P_GRACE_AGE = 'P a grace token row whose sign-in precedes the request is refused at the spend, token unspent';

/** The stored session id of a Caller, and the device key its own sign-in recorded (never a guess). */
async function bindingOf(who: Caller): Promise<{ sessionId: string; deviceKey: string }> {
  const anchor = await signIn(who);
  const row = (await pool.query('SELECT session_id::text AS session_id, device_key FROM step_up_tokens WHERE id = $1', [anchor.tokenId])).rows[0];
  expect(row.session_id && row.device_key).toBeTruthy();
  return { sessionId: String(row.session_id), deviceKey: String(row.device_key) };
}

/** A derived token row written directly, as a mint path that let it through would have written it. */
async function derivedRow(who: Caller, approvalId: string, provenance: 'grace' | 'batch', authenticatedAt: string): Promise<string> {
  const { sessionId, deviceKey } = await bindingOf(who);
  const digest = (await offerOf(who, approvalId)).decisionDigest;
  const value = `rhsu_${crypto.randomBytes(24).toString('base64url')}`;
  await pool.query(
    `INSERT INTO step_up_tokens (token_hash, principal_id, action, target_id, method, expires_at, provenance,
                                 authenticated_at, source_token_id, session_id, device_key, shown_digest)
     VALUES ($1, $2, 'approval.decide', $3, 'password', now() + interval '5 minutes', $4, ${authenticatedAt},
             CASE WHEN $4 = 'grace' THEN gen_random_uuid() ELSE NULL END, $5::uuid, $6, $7)`,
    [crypto.createHash('sha256').update(value).digest('hex'), who.principalId, approvalId, provenance, sessionId, deviceKey, digest]);
  return value;
}

describe('(P) the spend re-checks the token row (round-1 N1, N2)', () => {
  test(P_SESSION, async () => {
    const first = await decider('spend-a');
    const second = await sessionOf(DECIDER_ACCOUNT, 'spend-b');
    const request = await goalRequest();
    await signIn(first);
    const minted = await grace(first, request.id);
    expect(minted.status).toBe(200);
    const spent = await approve(second, request.id, minted.json.stepUpToken);
    expect([spent.status, spent.json?.code, (await tokenRow(minted.json.stepUpToken)).consumed_at, await approvalStatus(request.id)])
      .toEqual([403, 'STEP_UP_REQUIRED', null, 'pending']);
  });

  test(P_DEVICE, async () => {
    const who = await decider('spend-device');
    const request = await goalRequest();
    await signIn(who);
    const minted = await grace(who, request.id);
    expect(minted.status).toBe(200);
    const spent = await call(who, 'POST', `/approvals/${request.id}/approve`, { stepUpToken: minted.json.stepUpToken },
      { 'User-Agent': 'another-device' });
    expect([spent.status, spent.json?.code, (await tokenRow(minted.json.stepUpToken)).consumed_at, await approvalStatus(request.id)])
      .toEqual([403, 'STEP_UP_REQUIRED', null, 'pending']);
  });

  test(P_BATCH_CLASS, async () => {
    const who = await decider('spend-class');
    const credential = await storedChange('credential.issue');
    const value = await derivedRow(who, credential, 'batch', 'now()');
    const spent = await approve(who, credential, value);
    expect([spent.status, spent.json?.code, (await tokenRow(value)).consumed_at, await approvalStatus(credential)])
      .toEqual([403, 'STEP_UP_REQUIRED', null, 'pending']);
  });

  test(P_GRACE_AGE, async () => {
    const who = await decider('spend-age');
    const request = await goalRequest();
    const value = await derivedRow(who, request.id, 'grace', "now() - interval '1 hour'");
    const spent = await approve(who, request.id, value);
    expect([spent.status, spent.json?.code, (await tokenRow(value)).consumed_at, await approvalStatus(request.id)])
      .toEqual([403, 'STEP_UP_REQUIRED', null, 'pending']);
  });
});

// ─────────────────────────────── (S) switches ────────────────────────────────

export const S_OFF = 'S switching grace off refuses the mint and the spend of a token minted while it was on; batch likewise';
export const S_METHODS = 'S the methods route offers grace only with a live anchor of this session and device, and is unchanged otherwise';

describe('(S) the switches', () => {
  test(S_OFF, async () => {
    const who = await decider();
    const request = await goalRequest();
    const second = await goalRequest();
    await signIn(who);
    const minted = await grace(who, request.id);
    expect(minted.status).toBe(200);
    const batched = await batchSignIn(who, await manifestOf(who, [second.id]));
    expect(batched.status).toBe(200);
    process.env.RELAYHALL_STEP_UP_GRACE = 'off';
    process.env.RELAYHALL_APPROVAL_BATCH = 'off';
    const refusedMint = await grace(who, request.id, minted.json ? (await tokenRow(minted.json.stepUpToken)).shown_digest : undefined);
    const refusedBatch = await batchSignIn(who, [{ approvalId: second.id, decisionDigest: 'f'.repeat(64) }]);
    const spentGrace = await approve(who, request.id, minted.json.stepUpToken);
    const spentBatch = await approve(who, second.id, batched.json.batch[0].stepUpToken);
    expect([
      [refusedMint.status, refusedMint.json?.reason], [refusedBatch.status, refusedBatch.json?.code],
      [spentGrace.status, spentGrace.json?.code], [spentBatch.status, spentBatch.json?.code],
      await approvalStatus(request.id), await approvalStatus(second.id),
    ]).toEqual([
      [403, 'switch_off'], [403, 'STEP_UP_BATCH_UNAVAILABLE'], [403, 'STEP_UP_REQUIRED'], [403, 'STEP_UP_REQUIRED'], 'pending', 'pending',
    ]);
  });

  test(S_METHODS, async () => {
    const who = await decider();
    const before = await call(who, 'GET', '/auth/step-up/methods');
    expect(Object.keys(before.json).sort()).toEqual(['methods', 'preferred', 'success']);
    await signIn(who);
    const offered = await call(who, 'GET', '/auth/step-up/methods');
    expect(typeof offered.json.grace?.expiresAt).toBe('string');
    const elsewhere = await call(who, 'GET', '/auth/step-up/methods', undefined, { 'User-Agent': 'another-device' });
    expect(Object.keys(elsewhere.json).sort()).toEqual(['methods', 'preferred', 'success']);
    process.env.RELAYHALL_STEP_UP_GRACE = 'off';
    const off = await call(who, 'GET', '/auth/step-up/methods');
    expect(off.json).toEqual(before.json);
  });
});

describe('(CLI) E1530 relayhall approval approve-batch live integration', () => {
  const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');

  function runCliPty(configDir: string, argv: string[], password: string | null): Promise<{ code: number; stdout: string; stderr: string; prompted: boolean }> {
    const py = [
      'import json, os, pty, select, sys, time',
      'cli_path, cfg, pw = sys.argv[1], sys.argv[2], sys.argv[3]',
      'argv = json.loads(sys.argv[4])',
      'env = {k: v for k, v in os.environ.items() if k != "RELAYHALL_TOKEN"}',
      'env["RELAYHALL_API_URL"] = sys.argv[5]',
      'env["RELAYHALL_CONFIG_DIR"] = cfg',
      'out_r, out_w = os.pipe()',
      'err_r, err_w = os.pipe()',
      'pid, master = pty.fork()',
      'if pid == 0:',
      '    os.dup2(out_w, 1)',
      '    os.dup2(err_w, 2)',
      '    for fd in (out_r, out_w, err_r, err_w): os.close(fd)',
      '    os.execve(sys.executable, [sys.executable, cli_path, *argv], env)',
      'for fd in (out_w, err_w): os.close(fd)',
      'cap = {out_r: b"", err_r: b"", master: b""}',
      'open_fds = {out_r, err_r, master}',
      'prompted = False',
      'deadline = time.time() + 20',
      'while open_fds and time.time() < deadline:',
      '    ready, _, _ = select.select(list(open_fds), [], [], 0.2)',
      '    for fd in ready:',
      '        try: data = os.read(fd, 4096)',
      '        except OSError: data = b""',
      '        if not data: open_fds.discard(fd); continue',
      '        cap[fd] += data',
      '        if fd == master and not prompted and b"assword" in cap[master]:',
      '            prompted = True',
      '            if pw != "__NONE__": os.write(master, (pw + chr(10)).encode())',
      '_, status = os.waitpid(pid, 0)',
      'for fd in (out_r, err_r, master): os.close(fd)',
      'print(json.dumps({"code": os.waitstatus_to_exitcode(status), "stdout": cap[out_r].decode(), "stderr": cap[err_r].decode(), "prompted": prompted}))',
    ].join('\n');
    return new Promise((resolve, reject) => {
      const child = spawn('python3', ['-c', py, CLI_PATH, configDir, password ?? '__NONE__', JSON.stringify(argv), origin]);
      let out = '';
      let err = '';
      child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8'); });
      child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`pty helper failed (${code}): ${err}`));
          return;
        }
        resolve(JSON.parse(out.trim()));
      });
    });
  }

  test('login --account + approve-batch approves multiple requests with matching session_id and device_key', async () => {
    const req1 = await goalRequest('cli batch goal 1');
    const req2 = await goalRequest('cli batch goal 2');
    const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-e1530-cli-'));
    try {
      const login = await runCliPty(cfg, ['login', '--account', DECIDER_ACCOUNT.handle], PASSWORD);
      expect(login.code).toBe(0);
      expect(login.prompted).toBe(true);

      const batch = await runCliPty(cfg, ['approval', 'approve-batch', req1.id, req2.id, '--json'], PASSWORD);
      expect(batch.code).toBe(0);
      expect(batch.prompted).toBe(true);
      const parsedJson = JSON.parse(batch.stdout);
      expect(parsedJson).toMatchObject({ success: true, approvedCount: 2, totalCount: 2 });

      expect(await approvalStatus(req1.id)).toBe('approved');
      expect(await approvalStatus(req2.id)).toBe('approved');

      const tokens = await pool.query(
        `SELECT target_id, session_id::text AS session_id, device_key, consumed_at
           FROM step_up_tokens
          WHERE principal_id = $1 AND provenance = 'batch' AND target_id = ANY($2::text[])`,
        [DECIDER_ACCOUNT.id, [req1.id, req2.id]],
      );
      expect(tokens.rows).toHaveLength(2);
      expect(tokens.rows.every((r: any) => r.consumed_at !== null)).toBe(true);
      expect(tokens.rows[0].session_id).toBe(tokens.rows[1].session_id);
      expect(tokens.rows[0].device_key).toBe(tokens.rows[1].device_key);
    } finally {
      fs.rmSync(cfg, { recursive: true, force: true });
    }
  });

  test('N1 parity: batch token minted under CLI User-Agent is refused on different User-Agent and succeeds when matching', async () => {
    const who = await decider('cli-ua-parity');
    const req1 = await goalRequest('cli ua parity goal');
    const manifest = await manifestOf(who, [req1.id]);
    const minted = await call(who, 'POST', '/auth/step-up', {
      password: PASSWORD,
      action: 'approval.decide_batch',
      targetId: manifestHashOf(manifest),
      manifest,
    }, { 'User-Agent': 'relayhall-cli/1.0' });
    expect(minted.status).toBe(200);
    const token = minted.json.batch[0].stepUpToken;

    const mismatch = await call(who, 'POST', `/approvals/${req1.id}/approve`, {
      stepUpToken: token,
      shownDigest: manifest[0].decisionDigest,
    }, { 'User-Agent': 'another-cli-ua' });
    expect([mismatch.status, mismatch.json?.code]).toEqual([403, 'STEP_UP_REQUIRED']);
    expect(await approvalStatus(req1.id)).toBe('pending');
    expect((await tokenRow(token)).consumed_at).toBeNull();

    const matched = await call(who, 'POST', `/approvals/${req1.id}/approve`, {
      stepUpToken: token,
      shownDigest: manifest[0].decisionDigest,
    }, { 'User-Agent': 'relayhall-cli/1.0' });
    expect(matched.status).toBe(200);
    expect(await approvalStatus(req1.id)).toBe('approved');
    expect((await tokenRow(token)).consumed_at).not.toBeNull();
  });

  test('SSO-only Account session fails fast pre-prompt via GET /auth/step-up/methods', async () => {
    const ssoUser = await makeAccount('admin', 'sso-only');
    const idp = await pool.query(
      `INSERT INTO identity_providers (name, status, issuer, discovery_url, client_id, subject_immutable, provisioning_mode)
       VALUES ($1, 'active', $2, $3, 'cli-sso-test', true, 'jit') RETURNING id`,
      [`sso-test-${tag()}`, `https://idp-${tag()}.example.test`, `https://idp-${tag()}.example.test/.well-known/openid-configuration`],
    );
    const providerId = String(idp.rows[0].id);
    const link = await pool.query(
      `INSERT INTO identity_links (account_principal_id, link_kind, state, identity_provider_id, subject, promoted_at)
       VALUES ($1, 'sso', 'proven', $2, $3, now()) RETURNING id`,
      [ssoUser.id, providerId, `sub-${tag()}`],
    );
    const linkId = String(link.rows[0].id);
    const ssoSess = await loginSessionService.mint({ principalId: ssoUser.id, identityProviderId: providerId, identityLinkId: linkId });
    const req1 = await goalRequest('sso failfast goal');
    const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-e1530-sso-'));
    try {
      fs.writeFileSync(path.join(cfg, 'session.json'), JSON.stringify({
        api: origin,
        account: ssoUser.handle,
        cookie: ssoSess.token,
        expiresAt: '2099-01-01T00:00:00.000Z',
        expiresAtEpoch: 4070908800,
      }), { mode: 0o600 });

      const res = await runCliPty(cfg, ['approval', 'approve-batch', req1.id], PASSWORD);
      expect(res.code).toBe(3);
      expect(res.prompted).toBe(false);
      expect(res.stderr).toContain('SSO step-up only');
      expect(await approvalStatus(req1.id)).toBe('pending');
    } finally {
      fs.rmSync(cfg, { recursive: true, force: true });
      await pool.query('DELETE FROM auth_sessions WHERE principal_id = $1', [ssoUser.id]);
      await pool.query('DELETE FROM identity_links WHERE id = $1', [linkId]);
      await pool.query('DELETE FROM identity_providers WHERE id = $1', [providerId]);
    }
  });
});
