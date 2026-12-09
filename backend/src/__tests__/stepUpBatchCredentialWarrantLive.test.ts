/**
 * E1425 — A CONNECTOR'S CREDENTIAL REQUESTS AND WARRANT CREATIONS APPROVED
 * WITH ONE SIGN-IN, measured against a REAL PostgreSQL (cards aa3f2a58 and
 * 86bdd138; My requests and bulk approval design v0.2, slice S5: Change 1
 * moves kind `credential` and change target `warrant.create` from H to B;
 * Change 2 (D3, migration 233) names the batch on every decision's own row).
 *
 * Everything runs through the PRODUCTION `/auth` router and the PRODUCTION
 * protected routes over real rows: the Connectors file on the bearer door
 * (`POST /delegation/access-requests`), the decider signs in once with her own
 * password for the reviewed manifest (`POST /auth/step-up`, action
 * `approval.decide_batch`), and `POST /approvals/:id/approve` spends each
 * token inside the decide transaction.
 *
 *   (E) three warrant.create and two credential requests are approved with
 *       one sign-in; each `approval.approve` audit row and each
 *       `approval.approved` event names the batch (provenance `batch`, the
 *       manifest hash), and each token row carries it;
 *   (R) an id added after review is refused 409 STEP_UP_BATCH_MANIFEST_MISMATCH
 *       and mints nothing; a spent token replayed is refused, and a token
 *       presented for another request of the same batch is refused;
 *   (C) one request changed after it was shown is refused 409 and stays
 *       pending, while the other four are approved;
 *   (M) a token spends under its own manifest only: with two sign-ins over
 *       overlapping sets, each decision names the batch whose token it spent;
 *   (H) identity.role, warrant.edit, credential.issue and warrant.resume stay
 *       one at a time: never offered, refused `not_eligible` before any
 *       sign-in (credential.issue and warrant.resume pending her Q1).
 *
 * DESTRUCTIVE: writes principals, credentials, services, login sessions,
 * projects, approvals, warrants, step-up tokens and audit rows. It refuses any
 * deployment database and any non-local host, and FAILS - never skips -
 * without a disposable one (`npm run test:step-up-batch-credential-warrant`).
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: batch approval of credential and Warrant requests is measured on stored '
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
  throw new Error('The batch credential and Warrant suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_APPROVAL_BATCH: 'on',
  // Many requests per filer: the per-requester quota is not what is measured here.
  RELAYHALL_APPROVAL_QUOTA_PENDING: '1000000', RELAYHALL_APPROVAL_QUOTA_DAILY: '1000000',
});

const express = require('express');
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
const { manifestHashOf } = require('../utils/stepUpGrace');

jest.setTimeout(240_000);

const PASSWORD = 'batch credential warrant drill passphrase';
const REASON = 'Batch approval drill: the release runner needs this to finish its handover.';
const SYSTEM_ACTOR = { principalId: null, handle: 'step-up-batch-cw-suite', authMethod: 'system' };
const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number): string => new Date(Date.now() + days * DAY).toISOString();
const tag = (): string => crypto.randomBytes(5).toString('hex');
const parseJson = (value: unknown): any => (typeof value === 'string' ? JSON.parse(value) : value);

let server: http.Server;
let origin = '';

interface Caller { label: string; principalId: string; headers: Record<string, string> }
interface Answer { status: number; json: any }
type Manifest = Array<{ approvalId: string; decisionDigest: string }>;

async function call(who: { headers: Record<string, string> }, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'step-up-batch-cw-suite', ...who.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json };
}

async function makeAccount(role: string, label: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`batch-cw-${label}-${tag()}`, role]);
  return String(result.rows[0].id);
}

async function sessionOf(principalId: string, label: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

const CONNECTOR_SCOPES = ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'phases:read', 'reports:read', 'principals:read'];

/** A Connector of `accountId` with its own bearer credential (own() = parent). */
async function connectorOf(accountId: string): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'batch credential and Warrant drill connector', $3::jsonb) RETURNING id`,
    [`batch-cw-connector-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const id = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: id, scopes: CONNECTOR_SCOPES, label: `batch-cw-${tag()}`, transport: 'any' });
  return { label: 'connector', principalId: id, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function fileOnBearer(who: Caller, body: Record<string, unknown>): Promise<string> {
  const answered = await call(who, 'POST', '/delegation/access-requests', { reason: REASON, ...body });
  if (answered.status !== 202) throw new Error(`filing answered ${answered.status}: ${JSON.stringify(answered.json)}`);
  return String(answered.json.approval.id);
}

let USER: Caller;          // an ordinary Account: its Connectors file every request here
let DECIDER: Caller;       // root (role admin), with a password: decides every request here
let PROJECT = '';          // a Project of USER, the Warrants' anchor and ceiling
let TASK = '';             // a Task in PROJECT, the credential requests' related Task (AZ-A9 clause 3)

const exactRule = (type: string, ids: string[], verbs: string[]) => ({ resourceType: type, selectorForm: 'exact', selectorIds: ids, verbs });

/** A pending warrant.create on a fresh holder (one pending request per holder), filed by a Connector of USER. */
async function warrantCreate(extra: Record<string, unknown> = {}): Promise<string> {
  const writer = await connectorOf(USER.principalId);
  const holder = await connectorOf(USER.principalId);
  return fileOnBearer(writer, {
    kind: 'change', targetType: 'warrant.create', targetId: holder.principalId,
    change: {
      name: `batch-cw-warrant-${tag()}`, holderPrincipalId: holder.principalId, anchors: [{ anchorType: 'project', anchorId: PROJECT }],
      ceilingRules: [exactRule('project', [PROJECT], ['read'])], expiresAt: inDays(10), ...extra,
    },
  });
}

/** A pending kind-`credential` request: a new credential on its own filing Connector. */
async function credentialRequest(): Promise<string> {
  const connector = await connectorOf(USER.principalId);
  return fileOnBearer(connector, {
    kind: 'credential', requestedScopes: ['phases:read', 'phases:write'], requestedTransport: 'mcp', label: `batch-cw ${tag()}`,
    relatedTaskId: TASK,
  });
}

/** A change row of any target type, stored as filed rows are, for the class checks only (never decided). */
async function storedChange(targetType: string): Promise<string> {
  const result = await pool.query(
    `WITH a AS (
       INSERT INTO approvals (kind, status, requester_principal_id, session_evidence, target_type, target_id, change_spec, reason,
                              requested_scopes, requested_rules, pending_expires_at, requested_at)
       VALUES ('change', 'pending', $1::uuid, '{"kind":"step-up-batch-cw-suite"}'::jsonb, $2, $3, $4::jsonb, $5, '[]'::jsonb, '[]'::jsonb,
               now() + interval '1 day', now() - interval '1 hour')
       RETURNING id, target_type, target_id)
     INSERT INTO approval_change_objects (approval_id, ordinal, target_type, object_id, requester_account_id)
     SELECT id, 0, target_type, target_id, $1::uuid FROM a RETURNING approval_id`,
    [USER.principalId, targetType, crypto.randomUUID(), JSON.stringify({ type: targetType, before: {}, requested: {} }), REASON]);
  return String(result.rows[0].approval_id);
}

/** The board's offer for one approval (item read), equal to the hub's where the hub lists it. */
async function offerOf(approvalId: string): Promise<any> {
  const item = await call(DECIDER, 'GET', `/approvals/${approvalId}`);
  expect(item.status).toBe(200);
  return item.json.stepUpOffer ?? null;
}

async function manifestOf(ids: string[]): Promise<Manifest> {
  const out: Manifest = [];
  for (const id of ids) out.push({ approvalId: id, decisionDigest: (await offerOf(id)).decisionDigest });
  return out;
}

async function batchSignIn(who: Caller, manifest: Manifest, targetId = manifestHashOf(manifest)): Promise<Answer> {
  return call(who, 'POST', '/auth/step-up', { password: PASSWORD, action: 'approval.decide_batch', targetId, manifest });
}

const approve = (who: Caller, approvalId: string, stepUpToken: string): Promise<Answer> =>
  call(who, 'POST', `/approvals/${approvalId}/approve`, { stepUpToken });

async function approvalRow(id: string): Promise<any> {
  return (await pool.query('SELECT * FROM approvals WHERE id = $1', [id])).rows[0];
}

/** The step-up evidence each decision recorded on its own rows: the approval event and the audit row. */
async function decisionEvidence(id: string): Promise<{ event: any[]; audit: any[] }> {
  const event = await pool.query(
    `SELECT metadata FROM approval_events WHERE approval_id = $1 AND action = 'approval.approved' ORDER BY occurred_at, id`, [id]);
  const audit = await pool.query(
    `SELECT metadata FROM audit_events WHERE action = 'approval.approve' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at, id`, [id]);
  return {
    event: event.rows.map((r: any) => parseJson(r.metadata)?.stepUp ?? null),
    audit: audit.rows.map((r: any) => parseJson(r.metadata)?.stepUp ?? null),
  };
}

async function tokenRow(tokenValue: string): Promise<any> {
  const hash = crypto.createHash('sha256').update(tokenValue).digest('hex');
  return (await pool.query('SELECT * FROM step_up_tokens WHERE token_hash = $1', [hash])).rows[0];
}

async function fiveRequests(): Promise<{ warrants: string[]; credentials: string[]; ids: string[] }> {
  const warrants = [await warrantCreate(), await warrantCreate(), await warrantCreate()];
  const credentials = [await credentialRequest(), await credentialRequest()];
  return { warrants, credentials, ids: [...warrants, ...credentials] };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use('/auth', authRouter);
  registerProtectedRoutes((mount: string, ...handlers: any[]) => app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers));
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  USER = await sessionOf(await makeAccount('user', 'user'), 'user');
  const deciderId = await makeAccount('admin', 'root');
  await accountPasswordService.set(deciderId, PASSWORD, SYSTEM_ACTOR);
  DECIDER = await sessionOf(deciderId, 'root');
  const project = await call(USER, 'POST', '/projects', { name: `batch-cw project ${tag()}` });
  expect(project.status).toBe(201);
  PROJECT = String(project.json.project.id);
  const task = await call(USER, 'POST', '/tasks', { title: `batch-cw task ${tag()}`, description: 'batch drill', status: 'todo', project: PROJECT });
  expect(task.status).toBe(201);
  TASK = String(task.json.task.id);
});

afterEach(() => {
  process.env.RELAYHALL_APPROVAL_BATCH = 'on';
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  // This run's own requests still pending are lapsed on the way out, so a later suite on the same job
  // database never finds an administrator's Decision count filled by them. Only this run's chain is touched.
  if (USER) {
    const chain = `SELECT id FROM principals WHERE id = $1 OR parent_principal_id = $1`;
    await pool.query(
      `UPDATE approval_change_objects SET pending = FALSE
        WHERE pending AND approval_id IN (SELECT id FROM approvals WHERE requester_principal_id IN (${chain}) AND status = 'pending')`,
      [USER.principalId]).catch(() => undefined);
    await pool.query(
      `UPDATE approvals SET status = 'lapsed', lapse_reason = 'step-up batch credential and Warrant suite teardown', updated_at = now()
        WHERE requester_principal_id IN (${chain}) AND status = 'pending'`, [USER.principalId]);
  }
  await pool.end();
});

export const E_FIVE = 'E three warrant.create and two credential requests are approved with one sign-in, and every decision names its batch';
export const R_ADDED = 'R an id added after review is refused 409 STEP_UP_BATCH_MANIFEST_MISMATCH and mints nothing';
export const R_REPLAY = 'R a spent batch token replayed is refused, and a token presented for another request of its batch is refused';
export const C_CHANGED = 'C one request changed after it was shown is refused 409 and stays pending; the other four are approved';
export const M_OWN_MANIFEST = 'M with two sign-ins over overlapping sets, each decision names the batch whose token it spent';
export const H_STAY = 'H identity.role, warrant.edit, credential.issue and warrant.resume are never offered and are refused not_eligible';

describe('(E) one sign-in approves Warrant creations and credential requests (E1425)', () => {
  test(E_FIVE, async () => {
    const { warrants, credentials, ids } = await fiveRequests();
    for (const id of ids) expect(await offerOf(id)).toMatchObject({ class: 'B', grace: false, batch: true });
    const manifest = await manifestOf(ids);
    const signed = await batchSignIn(DECIDER, manifest);
    expect([signed.status, signed.json?.provenance, signed.json?.manifestHash]).toEqual([200, 'batch', manifestHashOf(manifest)]);
    expect(signed.json.batch.map((b: any) => b.approvalId).sort()).toEqual([...ids].sort());
    const hash = manifestHashOf(manifest);
    for (const item of signed.json.batch) expect((await tokenRow(item.stepUpToken)).manifest_hash).toBe(hash);
    const statuses = [];
    for (const item of signed.json.batch) statuses.push((await approve(DECIDER, item.approvalId, item.stepUpToken)).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
    for (const id of ids) {
      const evidence = await decisionEvidence(id);
      expect(evidence.event).toHaveLength(1);
      expect(evidence.audit).toHaveLength(1);
      for (const stepUp of [...evidence.event, ...evidence.audit]) {
        expect(stepUp).toMatchObject({ provenance: 'batch', manifestHash: hash, method: 'password' });
      }
    }
    for (const id of warrants) {
      const row = await approvalRow(id);
      expect([row.status, typeof parseJson(row.applied_effect)?.warrantId]).toEqual(['approved', 'string']);
    }
    for (const id of credentials) {
      const row = await approvalRow(id);
      // Approving started the 24-hour collect window the review page names.
      const window = new Date(row.collect_expires_at).getTime() - new Date(row.decided_at).getTime();
      expect([row.status, Math.abs(window - DAY) < 60_000]).toEqual(['approved', true]);
    }
  });
});

describe('(R) the batch cannot be widened or replayed', () => {
  test(R_ADDED, async () => {
    const reviewed = [await warrantCreate(), await credentialRequest()];
    const added = await credentialRequest();
    const manifest = await manifestOf(reviewed);
    const widened = [...manifest, ...(await manifestOf([added]))];
    const answer = await batchSignIn(DECIDER, widened, manifestHashOf(manifest));
    expect([answer.status, answer.json?.code]).toEqual([409, 'STEP_UP_BATCH_MANIFEST_MISMATCH']);
    const minted = await pool.query(
      `SELECT count(*)::int AS n FROM step_up_tokens WHERE principal_id = $1 AND provenance = 'batch' AND target_id = ANY($2::text[])`,
      [DECIDER.principalId, [...reviewed, added]]);
    expect(minted.rows[0].n).toBe(0);
  });

  test(R_REPLAY, async () => {
    const ids = [await warrantCreate(), await credentialRequest()];
    const signed = await batchSignIn(DECIDER, await manifestOf(ids));
    expect(signed.status).toBe(200);
    const [first, second] = signed.json.batch;
    expect((await approve(DECIDER, first.approvalId, first.stepUpToken)).status).toBe(200);
    const spentAt = (await tokenRow(first.stepUpToken)).consumed_at;
    const replay = await approve(DECIDER, first.approvalId, first.stepUpToken);
    const elsewhere = await approve(DECIDER, second.approvalId, first.stepUpToken);
    expect([
      [replay.status, replay.json?.code], [elsewhere.status, elsewhere.json?.code],
      (await approvalRow(second.approvalId)).status, (await tokenRow(second.stepUpToken)).consumed_at,
      String((await tokenRow(first.stepUpToken)).consumed_at) === String(spentAt),
      (await decisionEvidence(first.approvalId)).audit.length,
    ]).toEqual([[409, 'APPROVAL_NOT_PENDING'], [403, 'STEP_UP_REQUIRED'], 'pending', null, true, 1]);
  });
});

describe('(C) a request changed after it was shown', () => {
  test(C_CHANGED, async () => {
    const { ids } = await fiveRequests();
    const signed = await batchSignIn(DECIDER, await manifestOf(ids));
    expect(signed.status).toBe(200);
    const changed = ids[3];
    await pool.query("UPDATE approvals SET updated_at = now() + interval '1 second' WHERE id = $1", [changed]);
    const outcomes: Record<string, [number, string | null]> = {};
    for (const item of signed.json.batch) {
      const answer = await approve(DECIDER, item.approvalId, item.stepUpToken);
      outcomes[item.approvalId] = [answer.status, answer.json?.code ?? null];
    }
    expect(ids.map((id) => outcomes[id])).toEqual(ids.map((id) => (id === changed ? [409, 'APPROVAL_CHANGED_SINCE_SHOWN'] : [200, null])));
    const token = signed.json.batch.find((b: any) => b.approvalId === changed).stepUpToken;
    expect([(await approvalRow(changed)).status, (await tokenRow(token)).consumed_at]).toEqual(['pending', null]);
  });
});

describe('(M) each decision names the manifest of the token it spent', () => {
  test(M_OWN_MANIFEST, async () => {
    const shared = await credentialRequest();
    const onlyA = await warrantCreate();
    const onlyB = await warrantCreate();
    const manifestA = await manifestOf([shared, onlyA]);
    const manifestB = await manifestOf([shared, onlyB]);
    const signedA = await batchSignIn(DECIDER, manifestA);
    const signedB = await batchSignIn(DECIDER, manifestB);
    expect([signedA.status, signedB.status]).toEqual([200, 200]);
    const token = (signed: Answer, id: string): string => signed.json.batch.find((b: any) => b.approvalId === id).stepUpToken;
    // Spent across the two sign-ins, the later one first: each names its own manifest.
    expect((await approve(DECIDER, shared, token(signedB, shared))).status).toBe(200);
    expect((await approve(DECIDER, onlyA, token(signedA, onlyA))).status).toBe(200);
    expect((await approve(DECIDER, onlyB, token(signedB, onlyB))).status).toBe(200);
    // The shared request's other token approves nothing a second time.
    expect((await approve(DECIDER, shared, token(signedA, shared))).json?.code).toBe('APPROVAL_NOT_PENDING');
    const hashA = manifestHashOf(manifestA);
    const hashB = manifestHashOf(manifestB);
    const named = async (id: string) => {
      const evidence = await decisionEvidence(id);
      return [...evidence.event, ...evidence.audit].map((s) => s?.manifestHash ?? null);
    };
    expect([await named(shared), await named(onlyA), await named(onlyB)]).toEqual([[hashB, hashB], [hashA, hashA], [hashB, hashB]]);
  });
});

describe('(H) what stays one at a time (design v0.2 C1)', () => {
  test(H_STAY, async () => {
    const batchable = await warrantCreate();
    const refusals: Array<[string, unknown, number, string, unknown]> = [];
    for (const targetType of ['identity.role', 'warrant.edit', 'credential.issue', 'warrant.resume']) {
      const stored = await storedChange(targetType);
      const offer = await offerOf(stored);
      const manifest = [...(await manifestOf([batchable])), { approvalId: stored, decisionDigest: offer.decisionDigest }];
      const answer = await batchSignIn(DECIDER, manifest);
      refusals.push([targetType, [offer.class, offer.batch], answer.status, answer.json?.code, answer.json?.items]);
    }
    expect(refusals.map(([type, offered, status, code, items]) => [type, offered, status, code, (items as any[])?.map((i) => i.reason)]))
      .toEqual(['identity.role', 'warrant.edit', 'credential.issue', 'warrant.resume'].map((type) =>
        [type, ['H', false], 422, 'APPROVAL_BATCH_ITEM_INELIGIBLE', ['not_eligible']]));
    expect((await approvalRow(batchable)).status).toBe('pending');
  });
});
