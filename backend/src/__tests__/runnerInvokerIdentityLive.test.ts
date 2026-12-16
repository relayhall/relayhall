/**
 * Runner identity S1 (Runner Connector and invoker identity design v0.2, slice S1;
 * cards 94da35d1 and 7ad3f3f0): invoker provenance, the armed snapshot and the
 * per-Connector disclosure request, over a REAL PostgreSQL and the PRODUCTION router.
 *
 *   (M) migration 234: the tasks and services columns, their CHECKs and defaults;
 *       the live approvals_target_type_check equal to the file's list and to
 *       CHANGE_TARGET_TYPES; the head guard refuses a live constraint holding a
 *       value the file would drop (B4.2);
 *   (A) every A-1 path writes the invoker in the transaction of its audit row:
 *       a person arms, arms again, re-arms and creates armed (basis armed); the
 *       Task's automated Shepherd re-arms with an equal profile (basis retry, the
 *       person, invoked_at and the snapshot kept, the count + 1); the Shepherd
 *       re-arms after an edit (delegated, a new snapshot); another Connector arms
 *       (delegated, chain recorded); a Connector creates armed (delegated); a
 *       Blueprint step created armed (basis blueprint, the instance id); no
 *       person behind the chain (a Group-owned Connector: no invoker, the snapshot
 *       still taken — measured at the recordInvocation seam);
 *   (B) connector.invoker_disclosure (B2): the owner files a widening and cannot
 *       decide it; another non-administrator is refused; an administrator who is
 *       not the requester decides it under step-up and the four columns change; an
 *       administrator never decides a request it filed; a bearer of the owner files
 *       on the bearer door; another Account's Connector answers as an absent one;
 *       the spec, the Group list and staleness refuse by name;
 *   (K) Verifier V-207 K1/R3: arming an armed Task again runs the first arm's two
 *       checks (Connector selection, role drift) and writes nothing when either
 *       refuses, exactly as the first arm;
 *   (D) the A-7 direct doors, GET and PUT /services/:id/invoker-disclosure: the
 *       read for the Connector itself, its owner and an administrator, anyone else
 *       concealed; a bearer refused; the owner's widening refused; an administrator's
 *       widening only with step-up; the immediate narrowing by the owner; push back
 *       on refused (not decided by the design); an audit row for every change.
 *
 * DESTRUCTIVE: writes principals, credentials, services, projects, tasks, Blueprints,
 * approvals, step-up tokens and audit rows. It refuses any deployment database and any
 * non-local host, and FAILS, never skips, without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { insertGroupRow } from './support/groupRows';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the runner identity drill measures stored task, service, approval '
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
  throw new Error('Runner identity drill refuses a non-disposable database target');
}

const S2_ASSERTION_KEYS = JSON.stringify({
  'inv-s2-live': (crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64'),
});

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_GATEWAY_ISOLATION_SECRET: 'rs2-live-gateway-isolation-secret-32-bytes',
  RELAYHALL_KNOWLEDGE_ASSERTION_KEYS: S2_ASSERTION_KEYS,
  RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY: 'inv-s2-live',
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
const { serviceRegistry } = require('../services/ServiceRegistry');
const { CHANGE_TARGET_TYPES, getChangeTargetDefinition } = require('../utils/changeTargets');
const { recordInvocation, canonicalUnitInputsHash } = require('../services/InvokerProvenance');
const { changeRequestService } = require('../services/ChangeRequestService');
const { OAUTH_WELL_KNOWN_ROUTE_PATH } = require('../utils/oauthMetadata');
const knowledgeJwksRoutes = require('../routes/knowledgeJwks').default;
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { resetKnowledgeAssertionKeysetCache } = require('../services/KnowledgeAssertionSigner');
const {
  INVOKER_ASSERTION_TYP,
  assertInvokerPairwiseSecretConfigured,
  signInvokerAssertion,
} = require('../services/InvokerAssertionSigner');
const { invokerAssertionService } = require('../services/InvokerAssertionService');

jest.setTimeout(240_000);

// ──────────────────────────────── the app ────────────────────────────────────

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  app.use(OAUTH_WELL_KNOWN_ROUTE_PATH, knowledgeJwksRoutes);
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Caller { label: string; principalId: string; headers: Record<string, string> }
interface Connector extends Caller { serviceId: string; slug: string }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method, headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const parseJson = (value: unknown): any => (typeof value === 'string' ? JSON.parse(value) : value);
const REASON = 'Runner identity S1 drill: the run needs to know who asked for it.';
const SCOPES = ['tasks:read', 'tasks:write', 'projects:read', 'services:read', 'services:invoke', 'blueprints:read', 'approvals:read'];

async function makeAccount(role: string, label: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`rs1-${label}-${tag()}`, role]);
  return String(result.rows[0].id);
}

async function sessionFor(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function makeConnector(owner: Caller, label: string, descriptor: unknown = { options: [] }): Promise<Connector> {
  const slug = `rs1-${label}-${tag()}`;
  const reg = await serviceRegistry.register({ slug, name: slug, kind: 'connector', ownerAccountId: owner.principalId, descriptor }, owner.principalId);
  await serviceRegistry.update(reg.id, { status: 'published' }, reg.revision, owner.principalId);
  const principalId = String((await pool.query('SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid', [reg.id])).rows[0].pid);
  const { fullKey } = await principalService.issueCredential({
    principalId, label: `ck-${slug}`, scopes: SCOPES, createdByPrincipalId: owner.principalId,
  }, { principalId: owner.principalId, handle: owner.label, authMethod: 'session' });
  return { label: slug, principalId, serviceId: String(reg.id), slug, headers: { Authorization: `Bearer ${fullKey}` } };
}

async function makeGroup(label: string, status: 'active' | 'disabled' = 'active'): Promise<string> {
  const id = await insertGroupRow(pool, { name: `rs1 ${label} ${tag()}` });
  if (status !== 'active') await pool.query('UPDATE principals SET status = $2 WHERE id = $1', [id, status]);
  return id;
}

interface Provenance {
  invoker: string | null; basis: string | null; chain: string | null; invokedAt: string | null; retry: number;
  instance: string | null; service: string | null; unitRef: string | null; version: number | null; hash: string | null; autoStart: boolean;
}

async function provenanceOf(taskId: string): Promise<Provenance> {
  const r = (await pool.query(
    `SELECT invoker_principal_id::text AS invoker, invoker_basis AS basis, invoker_chain_principal_id::text AS chain,
            to_char(invoked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS invoked_at, invoker_retry_count AS retry,
            invoker_blueprint_instance_id::text AS instance, armed_service_id::text AS service, armed_unit_ref AS unit_ref,
            armed_descriptor_version AS version, armed_inputs_hash AS hash, auto_start
       FROM tasks WHERE id = $1`, [taskId])).rows[0];
  return {
    invoker: r.invoker, basis: r.basis, chain: r.chain, invokedAt: r.invoked_at, retry: Number(r.retry), instance: r.instance,
    service: r.service, unitRef: r.unit_ref, version: r.version === null ? null : Number(r.version), hash: r.hash, autoStart: r.auto_start === true,
  };
}

/** Writes the implementer's unitInputs straight into the profile: the edit A-9 compares (the S1 slice adds no editor). */
async function setInputs(taskId: string, inputs: Record<string, unknown>): Promise<void> {
  await pool.query(
    `UPDATE tasks SET execution_profile = COALESCE(execution_profile, '{}'::jsonb) || jsonb_build_object('unitInputs', $2::jsonb) WHERE id = $1`,
    [taskId, JSON.stringify(inputs)]);
}

async function decide(decider: Caller, approvalId: string, decision: 'approve' | 'deny' = 'approve', withStepUp = true): Promise<Answer> {
  if (!withStepUp) return call(decider, 'POST', `/approvals/${approvalId}/${decision}`, {});
  const stepUp = await stepUpService.mint(decider.principalId, 'approval.decide', approvalId, 'password');
  return call(decider, 'POST', `/approvals/${approvalId}/${decision}`, { stepUpToken: stepUp.token });
}

async function disclosureOf(serviceId: string): Promise<Record<string, unknown>> {
  const r = (await pool.query(
    `SELECT invoker_disclosure_group_ids::text[] AS groups, invoker_subject_mode AS mode, invoker_handle_disclosed AS handle,
            invoker_push_enabled AS push FROM services WHERE id = $1`, [serviceId])).rows[0];
  return { groupIds: [...r.groups].sort(), subjectMode: r.mode, handleDisclosed: r.handle, pushEnabled: r.push };
}

const statusOf = async (approvalId: string): Promise<string> =>
  String((await pool.query('SELECT status FROM approvals WHERE id = $1', [approvalId])).rows[0].status);

// ─────────────────────────────── fixtures ────────────────────────────────────

let OWNER: Caller;     // Account A, role user — owns the Connectors
let OTHER: Caller;     // Account B, role user
let OPERATOR: Caller;  // an administrator Account (role operator), not root
let OPERATOR2: Caller; // a second administrator
let ROOT: Caller;      // role admin
let PROJECT_ID: string;
let EXEC: Connector;   // the execution Connector, owned by A
let SHEP: Connector;   // the Shepherd Connector, owned by A
let OTHERC: Connector; // another Connector of A, neither Shepherd nor execution

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  OWNER = await sessionFor('owner', await makeAccount('user', 'owner'));
  OTHER = await sessionFor('other', await makeAccount('user', 'other'));
  OPERATOR = await sessionFor('operator', await makeAccount('operator', 'operator'));
  OPERATOR2 = await sessionFor('operator2', await makeAccount('operator', 'operator2'));
  ROOT = await sessionFor('root', await makeAccount('admin', 'root'));
  const project = await call(OWNER, 'POST', '/projects', { name: `RS1 drill ${tag()}` });
  expect(project.status).toBe(201);
  PROJECT_ID = String(project.json.project.id);
  EXEC = await makeConnector(OWNER, 'exec');
  SHEP = await makeConnector(OWNER, 'shep');
  OTHERC = await makeConnector(OWNER, 'otherc');
  // The Connectors' bearers write to the owner's Project.
  for (const c of [SHEP, OTHERC]) {
    for (const verb of ['read', 'write']) {
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
         VALUES ('principal', $1::uuid, 'project', $2::uuid, $3, $4::uuid) ON CONFLICT DO NOTHING`,
        [c.principalId, PROJECT_ID, verb, OWNER.principalId]);
    }
  }
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

// ─────────────────────────────── (M) the migration ───────────────────────────

describe('(M) migration 234', () => {
  const FILE = fs.readFileSync(path.join(__dirname, '..', 'migrations', '234_invoker_provenance_and_disclosure.sql'), 'utf8');
  const listOf = (text: string, anchor: string, end: string): string[] => {
    const start = text.indexOf(anchor);
    return [...text.slice(start, text.indexOf(end, start)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
  };

  it('the tasks columns: types, defaults and the server-written provenance CHECKs', async () => {
    const cols = (await pool.query(
      `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'tasks' AND (column_name LIKE 'invoke%' OR column_name LIKE 'armed_%') ORDER BY column_name`)).rows;
    expect(cols.map((c: any) => [c.column_name, c.data_type, c.is_nullable])).toEqual([
      ['armed_descriptor_version', 'integer', 'YES'], ['armed_inputs_hash', 'text', 'YES'], ['armed_service_id', 'uuid', 'YES'],
      ['armed_unit_ref', 'text', 'YES'], ['invoked_at', 'timestamp with time zone', 'YES'], ['invoker_basis', 'text', 'YES'],
      ['invoker_blueprint_instance_id', 'uuid', 'YES'], ['invoker_chain_principal_id', 'uuid', 'YES'],
      ['invoker_principal_id', 'uuid', 'YES'], ['invoker_retry_count', 'integer', 'NO'],
    ]);
    const task = await call(OWNER, 'POST', '/tasks', { title: `RS1 M ${tag()}`, description: 'm', status: 'todo', project: PROJECT_ID });
    expect(task.status).toBe(201);
    const id = String(task.json.task.id);
    for (const [column, value] of [
      ['invoker_basis', 'manual'], ['invoker_retry_count', -1], ['armed_unit_ref', 'Bad Ref'],
      ['armed_descriptor_version', 0], ['armed_inputs_hash', 'abc'],
    ] as Array<[string, unknown]>) {
      await expect(pool.query(`UPDATE tasks SET ${column} = $2 WHERE id = $1`, [id, value])).rejects.toMatchObject({ code: '23514' });
    }
    const p = await provenanceOf(id);
    expect([p.invoker, p.basis, p.hash, p.retry]).toEqual([null, null, null, 0]);
  });

  it('the services columns: an empty list, pairwise, handle off, push on; bounded and checked', async () => {
    expect(await disclosureOf(EXEC.serviceId)).toEqual({ groupIds: [], subjectMode: 'pairwise', handleDisclosed: false, pushEnabled: true });
    await expect(pool.query(`UPDATE services SET invoker_subject_mode = 'named' WHERE id = $1`, [EXEC.serviceId])).rejects.toMatchObject({ code: '23514' });
    const many = Array.from({ length: 65 }, () => crypto.randomUUID());
    await expect(pool.query(`UPDATE services SET invoker_disclosure_group_ids = $2::uuid[] WHERE id = $1`, [EXEC.serviceId, many]))
      .rejects.toMatchObject({ code: '23514' });
  });

  it('the live target vocabulary is the file\'s list, which is CHANGE_TARGET_TYPES and 232\'s plus the new target', async () => {
    const file234 = listOf(FILE, 'ADD CONSTRAINT approvals_target_type_check', '));');
    const file232 = listOf(fs.readFileSync(path.join(__dirname, '..', 'migrations', '232_principal_quota_overrides.sql'), 'utf8'),
      'ADD CONSTRAINT approvals_target_type_check', '));');
    expect(file234).toEqual([...file232, 'connector.invoker_disclosure']);
    expect(file234).toEqual([...CHANGE_TARGET_TYPES]);
    expect(file234).toHaveLength(89);
    const live = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approvals_target_type_check' AND conrelid = 'approvals'::regclass`)).rows[0].def);
    expect([...live.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1]).sort()).toEqual([...file234].sort());
  });

  it('the guard refuses a live constraint holding a value the file would drop, and changes nothing (B4.2)', async () => {
    const guard = FILE.slice(FILE.indexOf('DO $guard$'), FILE.indexOf('$guard$;') + '$guard$;'.length);
    const values = [...CHANGE_TARGET_TYPES, 'lane.neighbour_value'].map((v) => `'${v}'`).join(', ');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // The guard passes against the live constraint as migrated.
      await client.query('SAVEPOINT pass');
      await client.query(guard);
      await client.query('RELEASE SAVEPOINT pass');
      // A neighbour lane's value lands first: the guard names it and raises.
      await client.query('ALTER TABLE approvals DROP CONSTRAINT approvals_target_type_check');
      await client.query(`ALTER TABLE approvals ADD CONSTRAINT approvals_target_type_check CHECK (target_type IS NULL OR target_type IN (${values}))`);
      await expect(client.query(guard)).rejects.toThrow(/migration 234 would drop approvals target types the live constraint holds: lane\.neighbour_value/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    const live = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approvals_target_type_check' AND conrelid = 'approvals'::regclass`)).rows[0].def);
    expect(live).not.toContain('lane.neighbour_value');
  });
});

// ─────────────────────────────── (A) the A-1 paths ───────────────────────────

describe('(A) every A-1 path writes the invoker beside its audit row', () => {
  let T: string;
  let firstInvokedAt: string | null;
  let firstHash: string | null;

  async function armAudits(taskId: string): Promise<number> {
    return Number((await pool.query(
      `SELECT COUNT(*)::int AS n FROM audit_events WHERE resource_id = $1 AND action IN ('task.arm', 'task.rearm')`, [taskId])).rows[0].n);
  }

  beforeAll(async () => {
    const created = await call(OWNER, 'POST', '/tasks', {
      title: `RS1 A ${tag()}`, description: 'a-1', status: 'todo', project: PROJECT_ID, maxRunRetries: 10,
      executionProfile: { serviceId: EXEC.serviceId, options: {} },
    });
    if (created.status !== 201) throw new Error(`create ${created.status}: ${created.text}`);
    T = String(created.json.task.id);
    await setInputs(T, { b: 2, a: 'one' });
  });

  it('a person arms: that person, basis armed, the snapshot of the current profile', async () => {
    expect((await provenanceOf(T)).basis).toBeNull();
    const before = await armAudits(T);
    const armed = await call(OWNER, 'POST', `/tasks/${T}/arm`, {});
    expect(armed.status).toBe(200);
    const p = await provenanceOf(T);
    expect(p).toMatchObject({
      invoker: OWNER.principalId, basis: 'armed', chain: null, retry: 0, instance: null, autoStart: true,
      service: EXEC.serviceId, hash: canonicalUnitInputsHash({ a: 'one', b: 2 }),
    });
    expect(p.invokedAt).not.toBeNull();
    expect(await armAudits(T)).toBe(before + 1);
    firstInvokedAt = p.invokedAt;
    firstHash = p.hash;
  });

  it('the Task\'s automated Shepherd re-arms with an equal profile: basis retry, the person, invoked_at and snapshot kept', async () => {
    const roles = await call(OWNER, 'PATCH', `/tasks/${T}/roles`, { shepherdPrincipalId: SHEP.principalId });
    expect(roles.status).toBe(200);
    for (const expected of [1, 2]) {
      const rearmed = await call(SHEP, 'POST', `/tasks/${T}/rearm`, {});
      if (rearmed.status !== 200) throw new Error(`rearm ${rearmed.status}: ${rearmed.text}`);
      const p = await provenanceOf(T);
      expect(p).toMatchObject({ invoker: OWNER.principalId, basis: 'retry', chain: SHEP.principalId, retry: expected, hash: firstHash });
      expect(p.invokedAt).toBe(firstInvokedAt);
    }
  });

  it('the Shepherd re-arms after an edit: delegated to its owning Account, a new snapshot, the count reset', async () => {
    await setInputs(T, { b: 3, a: 'one' });
    const rearmed = await call(SHEP, 'POST', `/tasks/${T}/rearm`, {});
    expect(rearmed.status).toBe(200);
    const p = await provenanceOf(T);
    expect(p).toMatchObject({ invoker: OWNER.principalId, basis: 'delegated', chain: SHEP.principalId, retry: 0, hash: canonicalUnitInputsHash({ a: 'one', b: 3 }) });
    expect(p.invokedAt).not.toBe(firstInvokedAt);
    // A delegated invocation is never kept as a retry: the next Shepherd re-arm is delegated again.
    const again = await call(SHEP, 'POST', `/tasks/${T}/rearm`, {});
    if (again.status !== 200) throw new Error(`rearm ${again.status}: ${again.text}`);
    expect(await provenanceOf(T)).toMatchObject({ basis: 'delegated', retry: 0 });
  });

  it('a person arms an armed Task again: a new invocation in its name, beside its own audit row', async () => {
    const before = await armAudits(T);
    expect((await call(OWNER, 'POST', `/tasks/${T}/arm`, {})).status).toBe(200);
    expect(await provenanceOf(T)).toMatchObject({ invoker: OWNER.principalId, basis: 'armed', chain: null, retry: 0 });
    expect(await armAudits(T)).toBe(before + 1);
  });

  it('a person re-arms: that person, basis armed', async () => {
    const rearmed = await call(OWNER, 'POST', `/tasks/${T}/rearm`, {});
    if (rearmed.status !== 200) throw new Error(`rearm ${rearmed.status}: ${rearmed.text}`);
    expect(await provenanceOf(T)).toMatchObject({ invoker: OWNER.principalId, basis: 'armed', chain: null, retry: 0 });
  });

  it('another Connector arms: delegated to its owning Account, the chain recorded', async () => {
    expect((await call(OWNER, 'POST', `/tasks/${T}/park`, {})).status).toBe(200);
    const armed = await call(OTHERC, 'POST', `/tasks/${T}/arm`, { acknowledgeShepherd: true });
    if (armed.status !== 200) throw new Error(`arm by other connector ${armed.status}: ${armed.text}`);
    expect(await provenanceOf(T)).toMatchObject({ invoker: OWNER.principalId, basis: 'delegated', chain: OTHERC.principalId, retry: 0, autoStart: true });
  });

  it('parking writes nothing: the last invocation stays as recorded', async () => {
    const before = await provenanceOf(T);
    expect((await call(OWNER, 'POST', `/tasks/${T}/park`, {})).status).toBe(200);
    expect({ ...(await provenanceOf(T)), autoStart: true }).toEqual(before);
  });

  it('created armed: a person (basis armed) and a Connector (delegated)', async () => {
    const byPerson = await call(OWNER, 'POST', '/tasks', { title: `RS1 born ${tag()}`, description: 'c', status: 'todo', project: PROJECT_ID, autoStart: true });
    expect(byPerson.status).toBe(201);
    expect(await provenanceOf(String(byPerson.json.task.id))).toMatchObject({ invoker: OWNER.principalId, basis: 'armed', chain: null, autoStart: true });
    const byConnector = await call(OTHERC, 'POST', '/tasks', { title: `RS1 born c ${tag()}`, description: 'c', status: 'todo', project: PROJECT_ID, autoStart: true });
    if (byConnector.status !== 201) throw new Error(`create by connector ${byConnector.status}: ${byConnector.text}`);
    expect(await provenanceOf(String(byConnector.json.task.id))).toMatchObject({ invoker: OWNER.principalId, basis: 'delegated', chain: OTHERC.principalId });
    const parked = await call(OWNER, 'POST', '/tasks', { title: `RS1 parked ${tag()}`, description: 'c', status: 'todo', project: PROJECT_ID });
    expect(await provenanceOf(String(parked.json.task.id))).toMatchObject({ invoker: null, basis: null, hash: null });
  });

  it('a Blueprint step created armed: the instantiating person, basis blueprint, the instance id', async () => {
    const doc = {
      schemaVersion: 'rh.blueprint/1.0',
      blueprint: { key: `rs1-bp-${tag()}`, name: `RS1 BP ${tag()}`, version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
      parameters: [],
      target: { mode: 'new-project', project: { name: 'RS1 BP Project' }, allowExisting: true },
      phases: [],
      tasks: [
        { key: 'armed', title: 'Armed step', defaults: { autoStart: true } },
        { key: 'parked', title: 'Parked step' },
      ],
      dependencies: [], references: [], humanGates: [], reports: [],
    };
    const bp = await call(OWNER, 'POST', '/blueprints', doc);
    if (bp.status !== 201) throw new Error(`blueprint ${bp.status}: ${bp.text}`);
    const bpId = String(bp.json.blueprint.id);
    expect((await call(OWNER, 'POST', `/blueprints/${bpId}/versions/1/submit`, {})).status).toBe(200);
    const published = await call(ROOT, 'POST', `/blueprints/${bpId}/versions/1/publish`, {});
    if (published.status !== 200) throw new Error(`publish ${published.status}: ${published.text}`);
    for (const verb of ['read', 'use']) {
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
         VALUES ('principal', $1::uuid, 'blueprint', $2::uuid, $3, $4::uuid) ON CONFLICT DO NOTHING`,
        [OWNER.principalId, bpId, verb, ROOT.principalId]);
    }
    const inst = await call(OWNER, 'POST', `/blueprints/${bpId}/instantiations`,
      { target: { mode: 'existing-project', project: PROJECT_ID }, parameterValues: {} }, { 'Idempotency-Key': `rs1-inst-${tag()}-0123456789` });
    if (inst.status !== 201) throw new Error(`instantiate ${inst.status}: ${inst.text}`);
    const instanceId = String(inst.json.instantiationId);
    const tasks = (await pool.query(
      `SELECT id::text AS id, auto_start FROM tasks WHERE project_id = $1 AND title IN ('Armed step', 'Parked step') AND created_at > NOW() - INTERVAL '5 minutes'`,
      [PROJECT_ID])).rows;
    const armed = tasks.find((t: any) => t.auto_start === true);
    const parked = tasks.find((t: any) => t.auto_start !== true);
    expect(armed && parked).toBeTruthy();
    expect(await provenanceOf(armed.id)).toMatchObject({ invoker: OWNER.principalId, basis: 'blueprint', chain: null, instance: instanceId, retry: 0 });
    expect(await provenanceOf(parked.id)).toMatchObject({ invoker: null, basis: null, instance: null, hash: null });
    expect((await pool.query('SELECT 1 FROM blueprint_instantiations WHERE id = $1', [instanceId])).rows).toHaveLength(1);
  });

  it('no person behind the chain (a Connector no human Account owns): no invoker and no basis, the snapshot still taken (the seam)', async () => {
    // A Group is never a parent (AZ-A12 clause 3b): a Connector no person stands behind is a parentless one.
    const groupConnector = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status) VALUES ('service', $1, $1, 'active') RETURNING id`,
      [`rs1-unowned-${tag()}`])).rows[0].id);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const decision = await recordInvocation(client, { taskId: T, act: 'arm', actorPrincipalId: groupConnector });
      expect(decision).toMatchObject({ invokerPrincipalId: null, basis: null, chainPrincipalId: groupConnector, take: 'now' });
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const p = await provenanceOf(T);
    expect(p).toMatchObject({ invoker: null, basis: null, chain: groupConnector, retry: 0, hash: canonicalUnitInputsHash({ a: 'one', b: 3 }) });
  });

  it('no request field writes the provenance: a PATCH naming the columns changes none of them', async () => {
    const before = await provenanceOf(T);
    for (const key of ['invokerPrincipalId', 'invoker_principal_id', 'invokerBasis', 'armedInputsHash', 'invokedAt']) {
      const patched = await call(OWNER, 'PATCH', `/tasks/${T}`, { [key]: key === 'invokerBasis' ? 'armed' : key === 'armedInputsHash' ? 'f'.repeat(64) : key === 'invokedAt' ? '2031-01-02T03:04:05.000Z' : OTHER.principalId });
      expect([patched.status, patched.json?.code]).toEqual([400, 'SERVER_WRITTEN_FIELD']);
    }
    expect(await provenanceOf(T)).toEqual(before);
  });
});

// ─────────────────────────────── (B) connector.invoker_disclosure ───────────

describe('(B) connector.invoker_disclosure (B2)', () => {
  const TARGET = 'connector.invoker_disclosure';
  const file = (who: Caller, targetId: string, change: Record<string, unknown>) =>
    call(who, 'POST', '/approvals/requests', { reason: REASON, targetType: TARGET, targetId, change });

  it('the owner files a widening, cannot decide it, another non-administrator is refused, an administrator applies it', async () => {
    const group = await makeGroup('disclose');
    const filed = await file(OWNER, EXEC.serviceId, { subjectMode: 'direct', groupIds: [group], handleDisclosed: true });
    if (filed.status !== 202) throw new Error(`file ${filed.status}: ${filed.text}`);
    const id = String(filed.json.approval.id);
    const row = (await pool.query('SELECT kind, target_type, target_id::text AS target_id, change_spec FROM approvals WHERE id = $1', [id])).rows[0];
    expect([row.kind, row.target_type, row.target_id]).toEqual(['change', TARGET, EXEC.serviceId]);
    expect(parseJson(row.change_spec).before).toEqual({ groupIds: [], subjectMode: 'pairwise', handleDisclosed: false, pushEnabled: true });

    const byOwner = await decide(OWNER, id);
    expect([byOwner.status, byOwner.json?.code]).toEqual([403, 'SELF_DECISION_REFUSED']);
    // Another Account does not even see the request: concealed as absent.
    const byOther = await decide(OTHER, id);
    expect([byOther.status, byOther.json?.code]).toEqual([404, 'APPROVAL_NOT_FOUND']);
    const noStepUp = await decide(OPERATOR, id, 'approve', false);
    expect(noStepUp.status).toBeGreaterThanOrEqual(400);
    expect(await statusOf(id)).toBe('pending');
    expect(await disclosureOf(EXEC.serviceId)).toEqual({ groupIds: [], subjectMode: 'pairwise', handleDisclosed: false, pushEnabled: true });

    const byAdmin = await decide(OPERATOR, id);
    if (byAdmin.status !== 200) throw new Error(`admin decide ${byAdmin.status}: ${byAdmin.text}`);
    expect(await disclosureOf(EXEC.serviceId)).toEqual({ groupIds: [group], subjectMode: 'direct', handleDisclosed: true, pushEnabled: true });
    const audit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE resource_id = $1 AND action = 'service.invoker_disclosure.changed'`, [EXEC.serviceId])).rows;
    expect(audit).toHaveLength(1);
    const metadata = parseJson(audit[0].metadata);
    expect(metadata).toMatchObject({ approvalId: id, widens: ['groupAdded', 'subjectDirect', 'handleOn'], after: { groupCount: 1, subjectMode: 'direct' } });
    expect(JSON.stringify(metadata)).not.toContain(group);
  });

  it('an administrator never decides a request it filed; another administrator or root does', async () => {
    const filed = await file(OPERATOR, OTHERC.serviceId, { handleDisclosed: true });
    if (filed.status !== 202) throw new Error(`admin file ${filed.status}: ${filed.text}`);
    const id = String(filed.json.approval.id);
    const self = await decide(OPERATOR, id);
    expect([self.status, self.json?.code]).toEqual([403, 'SELF_DECISION_REFUSED']);
    // The Connector's own non-administrator owner does not see it on the decide route (concealed as absent) ...
    const byOwner = await decide(OWNER, id);
    expect([byOwner.status, byOwner.json?.code]).toEqual([404, 'APPROVAL_NOT_FOUND']);
    // ... and the decider arm itself (the one the hub's "decidable" flag and the decide route both read)
    // refuses it by name: the owner only files (the seam, below the concealment).
    const sessionKind = 'session';
    const ownerArm = await changeRequestService.changeDeciderArm(pool,
      { principalId: OWNER.principalId, isRoot: false, administratorOk: false, authMethod: sessionKind },
      { id, target_type: TARGET, bulk_mode: null });
    expect([ownerArm.standing, ownerArm.refusal?.status, ownerArm.refusal?.code]).toEqual([null, 403, 'INVOKER_DISCLOSURE_NEEDS_ADMINISTRATOR']);
    const adminSelfArm = await changeRequestService.changeDeciderArm(pool,
      { principalId: OPERATOR.principalId, isRoot: false, administratorOk: true, authMethod: sessionKind },
      { id, target_type: TARGET, bulk_mode: null });
    expect([adminSelfArm.standing, adminSelfArm.refusal?.code]).toEqual([null, 'SELF_DECISION_REFUSED']);
    const otherAdminArm = await changeRequestService.changeDeciderArm(pool,
      { principalId: OPERATOR2.principalId, isRoot: false, administratorOk: true, authMethod: sessionKind },
      { id, target_type: TARGET, bulk_mode: null });
    expect(otherAdminArm.standing).toBe('administrator');
    expect(await statusOf(id)).toBe('pending');
    const byRoot = await decide(ROOT, id);
    expect(byRoot.status).toBe(200);
    expect((await disclosureOf(OTHERC.serviceId)).handleDisclosed).toBe(true);
  });

  it('a bearer of the owner files on the bearer door; the owner\'s Account does not decide it', async () => {
    const filed = await call(SHEP, 'POST', '/delegation/access-requests', {
      kind: 'change', reason: REASON, targetType: TARGET, targetId: SHEP.serviceId, change: { pushEnabled: false },
    });
    if (filed.status !== 202) throw new Error(`bearer file ${filed.status}: ${filed.text}`);
    const id = String(filed.json.approval.id);
    const byOwner = await decide(OWNER, id);
    expect([byOwner.status, byOwner.json?.code]).toEqual([403, 'SELF_DECISION_REFUSED']);
    expect((await decide(OPERATOR2, id)).status).toBe(200);
    expect((await disclosureOf(SHEP.serviceId)).pushEnabled).toBe(false);
  });

  it('another Account\'s Connector answers exactly as an absent one', async () => {
    const a = await file(OTHER, EXEC.serviceId, { pushEnabled: false });
    const b = await file(OTHER, crypto.randomUUID(), { pushEnabled: false });
    expect([a.status, a.json?.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    expect(a.text).toBe(b.text);
  });

  it('the spec, the Group list and a no-op refuse by name; nothing is filed', async () => {
    const fresh = await makeConnector(OWNER, 'spec');
    const before = Number((await pool.query('SELECT COUNT(*)::int AS n FROM approvals WHERE target_id = $1', [fresh.serviceId])).rows[0].n);
    const extra = await file(OWNER, fresh.serviceId, { subjectMode: 'direct', grantee: OWNER.principalId });
    expect([extra.status, extra.json?.code]).toEqual([422, 'INVALID_ACCESS_REQUEST']);
    const empty = await file(OWNER, fresh.serviceId, {});
    expect([empty.status, empty.json?.code]).toEqual([422, 'INVALID_ACCESS_REQUEST']);
    const mode = await file(OWNER, fresh.serviceId, { subjectMode: 'named' });
    expect([mode.status, mode.json?.code]).toEqual([422, 'INVALID_ACCESS_REQUEST']);
    const noop = await file(OWNER, fresh.serviceId, { subjectMode: 'pairwise', pushEnabled: true });
    expect([noop.status, noop.json?.code]).toEqual([422, 'INVALID_ACCESS_REQUEST']);
    const unknownGroup = await file(OWNER, fresh.serviceId, { groupIds: [crypto.randomUUID()] });
    expect([unknownGroup.status, unknownGroup.json?.code]).toEqual([422, 'INVOKER_DISCLOSURE_GROUP_INVALID']);
    const disabledGroup = await file(OWNER, fresh.serviceId, { groupIds: [await makeGroup('disabled', 'disabled')] });
    expect([disabledGroup.status, disabledGroup.json?.code]).toEqual([422, 'INVOKER_DISCLOSURE_GROUP_INVALID']);
    const grantee = await file(OWNER, fresh.serviceId, { handleDisclosed: true });
    expect(grantee.status).toBe(202);
    const withGrantee = await call(OWNER, 'POST', '/approvals/requests', {
      reason: REASON, targetType: TARGET, targetId: fresh.serviceId, change: { pushEnabled: false }, granteePrincipalId: OTHER.principalId,
    });
    expect([withGrantee.status, withGrantee.json?.code]).toEqual([422, 'GRANTEE_NOT_ADMISSIBLE']);
    expect(Number((await pool.query('SELECT COUNT(*)::int AS n FROM approvals WHERE target_id = $1', [fresh.serviceId])).rows[0].n)).toBe(before + 1);
  });

  it('a request whose settings changed since filing does not apply', async () => {
    const fresh = await makeConnector(OWNER, 'stale');
    const filed = await file(OWNER, fresh.serviceId, { subjectMode: 'direct' });
    expect(filed.status).toBe(202);
    const id = String(filed.json.approval.id);
    await pool.query(`UPDATE services SET invoker_push_enabled = FALSE WHERE id = $1`, [fresh.serviceId]);
    const decided = await decide(OPERATOR, id);
    expect([decided.status, decided.json?.code]).toEqual([409, 'EDIT_STALE']);
    expect(await statusOf(id)).toBe('lapsed');
    expect(await disclosureOf(fresh.serviceId)).toEqual({ groupIds: [], subjectMode: 'pairwise', handleDisclosed: false, pushEnabled: false });
  });

  it('an approved disclosure spec missing any required field is refused instead of falling back to defaults (V-207 N2)', async () => {
    const fresh = await makeConnector(OWNER, 'incomplete-spec');
    const target = getChangeTargetDefinition(TARGET);
    expect(target?.apply).toBeDefined();
    for (const partial of [
      { subjectMode: 'direct' },
      { groupIds: [], subjectMode: 'direct', handleDisclosed: true },
      { groupIds: [], handleDisclosed: true, pushEnabled: true },
    ]) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await expect(target.apply(
          client,
          { id: crypto.randomUUID(), target_id: fresh.serviceId },
          partial,
          { deciderStanding: 'administrator' },
          { principalId: OPERATOR.principalId, handle: OPERATOR.label, authMethod: 'session' },
        )).rejects.toMatchObject({ status: 422, code: 'INVALID_ACCESS_REQUEST' });
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    }
    expect(await disclosureOf(fresh.serviceId)).toEqual({ groupIds: [], subjectMode: 'pairwise', handleDisclosed: false, pushEnabled: true });
  });
});

// ─────────────────────────────── (K) arming again (V-207 K1) ──────────────────

describe('(K) arming an armed Task again is as strict as the first arm (V-207 K1, R3)', () => {
  async function armAudits(taskId: string): Promise<number> {
    return Number((await pool.query(
      `SELECT COUNT(*)::int AS n FROM audit_events WHERE resource_id = $1 AND action = 'task.arm'`, [taskId])).rows[0].n);
  }
  async function setSelectabilityEnforced(on: boolean): Promise<void> {
    await pool.query('UPDATE connector_selectability_settings SET connector_selectability_enforced = $1 WHERE id = TRUE', [on]);
  }

  it('the Connector selection check: arming again refuses exactly as the first arm, and writes nothing', async () => {
    const created = await call(OWNER, 'POST', '/tasks', {
      title: `RS1 K sel ${tag()}`, description: 'k1', status: 'todo', project: PROJECT_ID,
      executionProfile: { serviceId: EXEC.serviceId, options: {} },
    });
    if (created.status !== 201) throw new Error(`create ${created.status}: ${created.text}`);
    const id = String(created.json.task.id);
    expect((await call(OWNER, 'POST', `/tasks/${id}/arm`, {})).status).toBe(200);
    const armed = await provenanceOf(id);
    const audits = await armAudits(id);
    try {
      // The board switches selection enforcement on: the Task's execution Connector has no valid naming.
      await setSelectabilityEnforced(true);
      const again = await call(OWNER, 'POST', `/tasks/${id}/arm`, {});
      expect([again.status, again.json?.code]).toEqual([409, 'CONNECTOR_SELECTION_INVALID']);
      const patched = await call(OWNER, 'PATCH', `/tasks/${id}`, { autoStart: true });
      expect([patched.status, patched.json?.code]).toEqual([409, 'CONNECTOR_SELECTION_INVALID']);
      expect(await provenanceOf(id)).toEqual(armed);
      expect(await armAudits(id)).toBe(audits);
      // The first arm of the same Task, from parked, answers the same.
      await pool.query('UPDATE tasks SET auto_start = FALSE WHERE id = $1', [id]);
      const first = await call(OWNER, 'POST', `/tasks/${id}/arm`, {});
      expect([first.status, first.json?.code]).toEqual([again.status, again.json?.code]);
    } finally {
      await setSelectabilityEnforced(false);
    }
  });

  it('the role drift check: a Connector choice withdrawn after the first arm refuses arming again, and writes nothing', async () => {
    const V1 = { options: [{ key: 'model', label: 'Model', type: 'enum', values: [{ value: 'k-old', label: 'Old K model' }, { value: 'k-new', label: 'New K model' }] }] };
    const V2 = { options: [{ key: 'model', label: 'Model', type: 'enum', values: [{ value: 'k-new', label: 'New K model' }] }] };
    const worker = await makeConnector(OWNER, 'kdrift', V1);
    const created = await call(OWNER, 'POST', '/tasks', {
      title: `RS1 K drift ${tag()}`, description: 'k1', status: 'todo', project: PROJECT_ID,
      executionProfile: { serviceId: worker.serviceId, descriptorVersion: 1, options: {} },
    });
    if (created.status !== 201) throw new Error(`create ${created.status}: ${created.text}`);
    const id = String(created.json.task.id);
    const upd = await pool.query(`UPDATE task_role_profiles SET model = 'k-old' WHERE task_id = $1::uuid AND role = 'implementer'`, [id]);
    expect(upd.rowCount).toBe(1);
    const firstArm = await call(OWNER, 'POST', `/tasks/${id}/arm`, {});
    if (firstArm.status !== 200) throw new Error(`arm ${firstArm.status}: ${firstArm.text}`);
    const armed = await provenanceOf(id);
    const audits = await armAudits(id);
    const svc = await serviceRegistry.getByIdOrSlug(worker.serviceId);
    await serviceRegistry.publishDescriptor(worker.serviceId, V2, svc.revision, OWNER.principalId);
    const again = await call(OWNER, 'POST', `/tasks/${id}/arm`, {});
    expect([again.status, again.json?.code]).toEqual([409, 'ROLE_NEEDS_ADJUSTMENT']);
    expect(await provenanceOf(id)).toEqual(armed);
    expect(await armAudits(id)).toBe(audits);
  });
});

// ─────────────────────────────── (D) the A-7 direct doors ─────────────────────

describe('(D) the A-7 direct doors: GET and PUT /services/:id/invoker-disclosure', () => {
  const DEFAULTS = { groupIds: [], subjectMode: 'pairwise', handleDisclosed: false, pushEnabled: true };
  const door = (serviceId: string) => `/services/${serviceId}/invoker-disclosure`;
  const changes = async (serviceId: string): Promise<any[]> => (await pool.query(
    `SELECT metadata FROM audit_events WHERE resource_id = $1 AND action = 'service.invoker_disclosure.changed' ORDER BY occurred_at, id`,
    [serviceId])).rows.map((r: any) => parseJson(r.metadata));
  const widenStepUp = async (who: Caller, serviceId: string): Promise<string> =>
    (await stepUpService.mint(who.principalId, 'service.invoker_disclosure.widen', serviceId.toLowerCase(), 'password')).token;

  let C: Connector;
  let G1: string;
  let G2: string;
  beforeAll(async () => {
    C = await makeConnector(OWNER, 'a7');
    G1 = await makeGroup('a7-one');
    G2 = await makeGroup('a7-two');
  });

  it('the read: the Connector itself, its owner and an administrator; ids only; anyone else as an absent Connector', async () => {
    const own = await call(C, 'GET', door(C.serviceId));
    expect(own.status).toBe(200);
    expect(own.json.invokerDisclosure).toEqual({ serviceId: C.serviceId, standing: 'connector', ...DEFAULTS });
    const byOwner = await call(OWNER, 'GET', door(C.serviceId));
    expect([byOwner.status, byOwner.json?.invokerDisclosure?.standing]).toEqual([200, 'owner']);
    const bySlug = await call(OWNER, 'GET', door(C.slug));
    expect([bySlug.status, bySlug.json?.invokerDisclosure?.serviceId]).toEqual([200, C.serviceId]);
    const byAdmin = await call(OPERATOR, 'GET', door(C.serviceId));
    expect([byAdmin.status, byAdmin.json?.invokerDisclosure?.standing]).toEqual([200, 'administrator']);
    const absent = await call(OTHER, 'GET', door(crypto.randomUUID()));
    expect([absent.status, absent.json?.code]).toEqual([404, 'RESOURCE_NOT_FOUND']);
    for (const who of [OTHER, OTHERC, SHEP]) {
      const refused = await call(who, 'GET', door(C.serviceId));
      expect({ who: who.label, status: refused.status, json: refused.json }).toEqual({ who: who.label, status: 404, json: absent.json });
    }
  });

  it('a bearer never writes: refused with the request door named for readable services, 404 for unreadable (V-219 N3)', async () => {
    for (const who of [C, SHEP]) {
      const put = await call(who, 'PUT', door(C.serviceId), { pushEnabled: false });
      expect([put.status, put.json?.code]).toEqual([403, 'BEARER_ACT_REQUIRES_SESSION']);
      expect(put.json?.file).toMatchObject({ targetType: 'connector.invoker_disclosure' });
    }
    const capped = await makeConnector(OTHER, 'a7-capped');
    await pool.query(
      `UPDATE principals SET own_expression = $2::jsonb WHERE id = $1::uuid`,
      [capped.principalId, JSON.stringify({ scopes: 'parent', objects: [] })],
    );
    const unreadable = await call(capped, 'PUT', door(C.serviceId), { pushEnabled: false });
    const absent = await call(capped, 'PUT', door(crypto.randomUUID()), { pushEnabled: false });
    expect([unreadable.status, unreadable.json]).toEqual([404, absent.json]);
    expect(await disclosureOf(C.serviceId)).toEqual(DEFAULTS);
    expect(await changes(C.serviceId)).toEqual([]);
  });

  it('the owner cannot widen directly (403, pointed at the request), and another Account is concealed', async () => {
    for (const change of [{ groupIds: [G1] }, { subjectMode: 'direct' }, { handleDisclosed: true }, { handleDisclosed: true, pushEnabled: false }]) {
      const put = await call(OWNER, 'PUT', door(C.serviceId), change);
      expect({ change, status: put.status, code: put.json?.code }).toEqual({ change, status: 403, code: 'INVOKER_DISCLOSURE_WIDEN_REQUIRES_ADMINISTRATOR' });
    }
    const other = await call(OTHER, 'PUT', door(C.serviceId), { pushEnabled: false });
    const absent = await call(OTHER, 'PUT', door(crypto.randomUUID()), { pushEnabled: false });
    expect([other.status, other.json]).toEqual([404, absent.json]);
    expect(await disclosureOf(C.serviceId)).toEqual(DEFAULTS);
    expect(await changes(C.serviceId)).toEqual([]);
  });

  it('an administrator widens only with a step-up bound to the act and the Connector; the change is audited without the Group list', async () => {
    const without = await call(OPERATOR, 'PUT', door(C.serviceId), { groupIds: [G1, G2], subjectMode: 'direct', handleDisclosed: true });
    expect([without.status, without.json?.code]).toEqual([403, 'STEP_UP_REQUIRED']);
    const wrongTarget = await call(OPERATOR, 'PUT', door(C.serviceId), {
      groupIds: [G1, G2], subjectMode: 'direct', handleDisclosed: true, stepUpToken: await widenStepUp(OPERATOR, EXEC.serviceId),
    });
    expect(wrongTarget.status).toBeGreaterThanOrEqual(400);
    expect(await disclosureOf(C.serviceId)).toEqual(DEFAULTS);

    const token = await widenStepUp(OPERATOR, C.serviceId);
    const widened = await call(OPERATOR, 'PUT', door(C.serviceId), { groupIds: [G1, G2], subjectMode: 'direct', handleDisclosed: true, stepUpToken: token });
    if (widened.status !== 200) throw new Error(`widen ${widened.status}: ${widened.text}`);
    expect(widened.json.widens).toEqual(['groupAdded', 'subjectDirect', 'handleOn']);
    expect(await disclosureOf(C.serviceId)).toEqual({ groupIds: [G1, G2].sort(), subjectMode: 'direct', handleDisclosed: true, pushEnabled: true });
    const replay = await call(OPERATOR, 'PUT', door(C.serviceId), { groupIds: [G1], subjectMode: 'direct', handleDisclosed: true, stepUpToken: token });
    expect(replay.status).toBe(200); // a pure narrowing (G2 removed) needs no step-up
    const rows = await changes(C.serviceId);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ door: 'direct', standing: 'administrator', widens: ['groupAdded', 'subjectDirect', 'handleOn'], narrows: [],
      before: { groupCount: 0, subjectMode: 'pairwise' }, after: { groupCount: 2, subjectMode: 'direct', handleDisclosed: true } });
    expect(rows[0].stepUpTokenId).toBeTruthy();
    expect(rows[1]).toMatchObject({ door: 'direct', widens: [], narrows: ['groupRemoved'] });
    expect(JSON.stringify(rows)).not.toContain(G1);
    expect(JSON.stringify(rows)).not.toContain(G2);
    // The spent token does not widen again.
    const spent = await call(OPERATOR, 'PUT', door(C.serviceId), { groupIds: [G1, G2], stepUpToken: token });
    expect(spent.status).toBeGreaterThanOrEqual(400);
    expect((await disclosureOf(C.serviceId)).groupIds).toEqual([G1]);
  });

  it('the owner narrows immediately, without approval or step-up; push off; push back on is refused for everyone', async () => {
    const narrowed = await call(OWNER, 'PUT', door(C.serviceId), { groupIds: [], subjectMode: 'pairwise', handleDisclosed: false });
    if (narrowed.status !== 200) throw new Error(`narrow ${narrowed.status}: ${narrowed.text}`);
    expect(narrowed.json.narrows).toEqual(['groupRemoved', 'subjectPairwise', 'handleOff']);
    const pushOff = await call(OWNER, 'PUT', door(C.serviceId), { pushEnabled: false });
    expect([pushOff.status, pushOff.json?.narrows]).toEqual([200, ['pushOff']]);
    expect(await disclosureOf(C.serviceId)).toEqual({ ...DEFAULTS, pushEnabled: false });
    const ownerOn = await call(OWNER, 'PUT', door(C.serviceId), { pushEnabled: true });
    expect([ownerOn.status, ownerOn.json?.code]).toEqual([409, 'INVOKER_DISCLOSURE_PUSH_ON_UNDECIDED']);
    const adminOn = await call(OPERATOR, 'PUT', door(C.serviceId), { pushEnabled: true, stepUpToken: await widenStepUp(OPERATOR, C.serviceId) });
    expect([adminOn.status, adminOn.json?.code]).toEqual([409, 'INVOKER_DISCLOSURE_PUSH_ON_UNDECIDED']);
    expect((await disclosureOf(C.serviceId)).pushEnabled).toBe(false);
    const rows = await changes(C.serviceId);
    expect(rows.slice(-2).map((r) => [r.standing, r.narrows])).toEqual([['owner', ['groupRemoved', 'subjectPairwise', 'handleOff']], ['owner', ['pushOff']]]);
    expect(rows.slice(-2).every((r) => r.stepUpTokenId === undefined)).toBe(true);
  });

  it('a no-op, a malformed body and an inactive Group refuse by name; nothing changes', async () => {
    const fresh = await makeConnector(OWNER, 'a7b');
    const noop = await call(OWNER, 'PUT', door(fresh.serviceId), { subjectMode: 'pairwise' });
    expect([noop.status, noop.json?.code]).toEqual([422, 'INVOKER_DISCLOSURE_UNCHANGED']);
    const empty = await call(OWNER, 'PUT', door(fresh.serviceId), {});
    expect([empty.status, empty.json?.code]).toEqual([422, 'INVALID_SERVICE_VALUE']);
    const unknown = await call(OWNER, 'PUT', door(fresh.serviceId), { pushEnabled: false, grantee: OTHER.principalId });
    expect([unknown.status, unknown.json?.code]).toEqual([400, 'UNKNOWN_FIELD']);
    const mode = await call(OWNER, 'PUT', door(fresh.serviceId), { subjectMode: 'named' });
    expect([mode.status, mode.json?.code]).toEqual([422, 'INVALID_SERVICE_VALUE']);
    const disabled = await call(OPERATOR, 'PUT', door(fresh.serviceId), {
      groupIds: [await makeGroup('a7-disabled', 'disabled')], stepUpToken: await widenStepUp(OPERATOR, fresh.serviceId),
    });
    expect([disabled.status, disabled.json?.code]).toEqual([422, 'INVOKER_DISCLOSURE_GROUP_INVALID']);
    expect(await disclosureOf(fresh.serviceId)).toEqual(DEFAULTS);
    expect(await changes(fresh.serviceId)).toEqual([]);
  });

  it('narrowing a Group list with a kept Group that became inactive says to remove it too, and removing it succeeds (V-219 N2)', async () => {
    const fresh = await makeConnector(OWNER, 'a7-narrow-inactive');
    const keepInactive = await makeGroup('a7-kept-inactive');
    const dropActive = await makeGroup('a7-dropped-active');
    const widened = await call(OPERATOR, 'PUT', door(fresh.serviceId), {
      groupIds: [keepInactive, dropActive],
      stepUpToken: await widenStepUp(OPERATOR, fresh.serviceId),
    });
    expect(widened.status).toBe(200);
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [keepInactive]);

    const keepOnlyInactive = await call(OWNER, 'PUT', door(fresh.serviceId), { groupIds: [keepInactive] });
    expect([keepOnlyInactive.status, keepOnlyInactive.json?.code]).toEqual([422, 'INVOKER_DISCLOSURE_GROUP_INVALID']);
    expect(String(keepOnlyInactive.json?.error ?? keepOnlyInactive.json?.message ?? '')).toMatch(/remove it too/i);
    expect(await disclosureOf(fresh.serviceId)).toEqual({ ...DEFAULTS, groupIds: [keepInactive, dropActive].sort() });

    const removedToo = await call(OWNER, 'PUT', door(fresh.serviceId), { groupIds: [dropActive] });
    expect([removedToo.status, removedToo.json?.narrows]).toEqual([200, ['groupRemoved']]);
    expect(await disclosureOf(fresh.serviceId)).toEqual({ ...DEFAULTS, groupIds: [dropActive] });
  });

  it('a request filed before a direct change no longer applies', async () => {
    const fresh = await makeConnector(OWNER, 'a7c');
    const filed = await call(OWNER, 'POST', '/approvals/requests', {
      reason: REASON, targetType: 'connector.invoker_disclosure', targetId: fresh.serviceId, change: { subjectMode: 'direct' },
    });
    expect(filed.status).toBe(202);
    expect((await call(OWNER, 'PUT', door(fresh.serviceId), { pushEnabled: false })).status).toBe(200);
    const approvalId = String(filed.json.approval.id);
    const decided = await decide(OPERATOR, approvalId);
    expect([decided.status, decided.json?.code]).toEqual([409, 'EDIT_STALE']);
    expect(await statusOf(approvalId)).toBe('lapsed');
    expect(await disclosureOf(fresh.serviceId)).toEqual({ ...DEFAULTS, pushEnabled: false });
  });
});

describe('(N) D-61: Timeline notice to Connector owner whenever an admin widens or narrows invoker disclosure', () => {
  const door = (serviceId: string) => `/services/${serviceId}/invoker-disclosure`;
  const timelineOf = async (who: Caller, extra = ''): Promise<any[]> => {
    const res = await call(who, 'GET', `/notifications/timeline${extra}`);
    if (res.status !== 200) throw new Error(`timeline ${res.status}: ${res.text}`);
    return res.json.items ?? [];
  };

  it('notifies the Connector owner on Timeline for admin direct widen/narrow and change-request approval, concealed from non-owners/bearers/other admins, without Group ids', async () => {
    const target = await makeConnector(OWNER, 'd61-notice');
    const g1 = await makeGroup('d61-g1');
    const g2 = await makeGroup('d61-g2');
    const otherAdminId = await makeAccount('admin', 'd61-other-admin');
    const otherAdmin = await sessionFor('d61-other-admin', otherAdminId);

    // 1. Admin direct widen -> owner sees Timeline notice carrying widens + counts/switches, zero Group UUIDs.
    const widenToken = (await stepUpService.mint(OPERATOR.principalId, 'service.invoker_disclosure.widen', target.serviceId.toLowerCase(), 'password')).token;
    const directWiden = await call(OPERATOR, 'PUT', door(target.serviceId), {
      groupIds: [g1, g2], subjectMode: 'direct', handleDisclosed: true, stepUpToken: widenToken,
    });
    expect(directWiden.status).toBe(200);

    const ownerItemsAfterWiden = await timelineOf(OWNER);
    const widenRow = ownerItemsAfterWiden.find((it) => it.object?.type === 'service' && it.object?.id === target.serviceId);
    expect(widenRow).toBeDefined();
    expect(widenRow.kind).toBe('service');
    expect(widenRow.detail).toMatchObject({
      name: 'service.invoker_disclosure_changed',
      door: 'direct',
      widens: ['groupAdded', 'subjectDirect', 'handleOn'],
      narrows: [],
    });
    expect(JSON.stringify(ownerItemsAfterWiden)).not.toContain(g1);
    expect(JSON.stringify(ownerItemsAfterWiden)).not.toContain(g2);

    // 2. Admin direct narrow -> owner sees a second Timeline notice with narrows.
    const directNarrow = await call(OPERATOR, 'PUT', door(target.serviceId), { groupIds: [g1], handleDisclosed: false });
    expect(directNarrow.status).toBe(200);
    const ownerServiceItems = (await timelineOf(OWNER, '?type=service')).filter((it) => it.object?.id === target.serviceId);
    expect(ownerServiceItems.length).toBeGreaterThanOrEqual(2);
    expect(ownerServiceItems[0].detail).toMatchObject({
      name: 'service.invoker_disclosure_changed',
      door: 'direct',
      widens: [],
      narrows: ['groupRemoved', 'handleOff'],
    });

    // 3. Owner self-narrow emits NO admin-change Timeline notice.
    const countBeforeSelfNarrow = ownerServiceItems.length;
    const ownerNarrow = await call(OWNER, 'PUT', door(target.serviceId), { groupIds: [] });
    expect(ownerNarrow.status).toBe(200);
    const afterSelfNarrow = (await timelineOf(OWNER, '?type=service')).filter((it) => it.object?.id === target.serviceId);
    expect(afterSelfNarrow).toHaveLength(countBeforeSelfNarrow);

    // 4. Approved connector.invoker_disclosure change request -> owner sees change_request Timeline notice.
    const reqRes = await call(OWNER, 'POST', '/approvals/requests', {
      reason: REASON, targetType: 'connector.invoker_disclosure', targetId: target.serviceId, change: { groupIds: [g2] },
    });
    expect(reqRes.status).toBe(202);
    const decided = await decide(OPERATOR, String(reqRes.json.approval.id));
    expect(decided.status).toBe(200);
    const afterCr = (await timelineOf(OWNER, `?type=service&q=${encodeURIComponent(target.slug)}`)).filter((it) => it.object?.id === target.serviceId);
    expect(afterCr[0].detail).toMatchObject({
      name: 'service.invoker_disclosure_changed',
      door: 'change_request',
      widens: ['groupAdded'],
      narrows: [],
    });
    expect(JSON.stringify(afterCr)).not.toContain(g2);

    // 5. Concealment: other human, non-owner admin, the Connector itself, and other Connectors see zero rows.
    for (const outsider of [OTHER, otherAdmin, target, OTHERC]) {
      const items = await timelineOf(outsider);
      expect(items.filter((it) => it.object?.id === target.serviceId)).toEqual([]);
    }
  });
});

// ─────────────────────────────── (E) Pull S2 (A-2..A-6, A-9, MCP) ────────────

describe('(E) Invoker identity pull statement, JWKS, introspect, A-9 staleness, timeline & MCP (S2)', () => {
  const UNIT_DESC = {
    options: [],
    units: [
      { unitRef: 'unit.deploy', kind: 'workflow', title: 'Deploy', inputs: [{ key: 'env', label: 'Env', type: 'string' }] },
      { unitRef: 'unit.other', kind: 'workflow', title: 'Other', inputs: [{ key: 'env', label: 'Env', type: 'string' }] },
    ],
  };

  function verifyJwsWithJwks(token: string, jwks: { keys: Array<Record<string, unknown>> }): {
    header: Record<string, any>;
    claims: Record<string, any>;
  } {
    const parts = token.split('.');
    expect(parts).toHaveLength(3);
    const [hB64, pB64, sB64] = parts;
    const header = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'));
    const jwk = jwks.keys.find((k) => k.kid === header.kid);
    expect(jwk).toBeTruthy();
    const pubKey = crypto.createPublicKey({ key: jwk as any, format: 'jwk' });
    const ok = crypto.verify(null, Buffer.from(`${hB64}.${pB64}`, 'utf8'), pubKey, Buffer.from(sB64, 'base64url'));
    expect(ok).toBe(true);
    return { header, claims };
  }

  async function callMcp(who: Caller, name: string, args: Record<string, unknown>): Promise<any> {
    const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...who.headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    const text = await res.text();
    const trimmed = text.trim();
    const dataLine = trimmed.startsWith('data:')
      ? trimmed.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).pop() ?? '{}'
      : trimmed;
    const rpc = JSON.parse(dataLine);
    expect(res.status).toBe(200);
    if (rpc.error) throw new Error(`MCP error ${JSON.stringify(rpc.error)}`);
    const contentText = rpc.result?.content?.[0]?.text;
    let payload: any = rpc.result;
    if (contentText) {
      try { payload = JSON.parse(contentText); } catch { payload = { text: contentText }; }
    }
    return { isError: Boolean(rpc.result?.isError), payload };
  }

  it('serves identical JWKS bytes on both well-known suffixes and issues/verifies A-2 statements with live groups & directory staleness', async () => {
    const jwksInv = await fetch(`${origin}/.well-known/relayhall-assertion-jwks`);
    const jwksKnow = await fetch(`${origin}/.well-known/knowledge-assertion-jwks`);
    expect(jwksInv.status).toBe(200);
    expect(jwksKnow.status).toBe(200);
    const bodyInv = await jwksInv.text();
    const bodyKnow = await jwksKnow.text();
    expect(bodyInv).toBe(bodyKnow);
    const jwks = JSON.parse(bodyInv);
    expect(jwks.keys.length).toBeGreaterThanOrEqual(1);

    const conn = await makeConnector(OWNER, 's2-pull', UNIT_DESC);
    await pool.query(
      `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, owner_principal_id, updated_by_principal_id)
       VALUES ($1::uuid, TRUE, 'everyone', $2::uuid, $2::uuid)
       ON CONFLICT (service_id) DO UPDATE SET is_enabled = TRUE, audience_mode = 'everyone'`,
      [conn.serviceId, OWNER.principalId],
    );
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1::uuid, 'service', $2::uuid, 'invoke', $1::uuid) ON CONFLICT DO NOTHING`,
      [OWNER.principalId, conn.serviceId],
    );
    for (const verb of ['read', 'write']) {
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
         VALUES ('principal', $1::uuid, 'project', $2::uuid, $3, $4::uuid) ON CONFLICT DO NOTHING`,
        [conn.principalId, PROJECT_ID, verb, OWNER.principalId],
      );
    }
    const localG = await makeGroup('s2-local');
    const hiddenG = await makeGroup('s2-hidden');
    const dirG = await makeGroup('s2-dir');
    const idpId = crypto.randomUUID();
    const idpIssuer = `https://idp-${tag()}.example`;
    await pool.query(
      `INSERT INTO identity_providers (id, name, issuer, discovery_url, client_id, subject_immutable, status, scim_heartbeat_interval_hours)
       VALUES ($1::uuid, $2, $3, $4, 'rs2-client', TRUE, 'disabled', 1)`,
      [idpId, `rs2-idp-${tag()}`, idpIssuer, `${idpIssuer}/.well-known/openid-configuration`],
    );
    await pool.query(`UPDATE groups SET identity_provider_id = $2::uuid, external_group_ref = $3 WHERE id = $1::uuid`, [dirG, idpId, `ext-${tag()}`]);
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source)
       VALUES ($1::uuid, $4::uuid, 'local'), ($2::uuid, $4::uuid, 'local'), ($3::uuid, $4::uuid, 'directory')`,
      [localG, hiddenG, dirG, OWNER.principalId],
    );

    // Grant GROUP disclosure via operator + step-up (A-7).
    const stepUp = await stepUpService.mint(OPERATOR.principalId, 'service.invoker_disclosure.widen', conn.serviceId, 'password');
    const wid = await call(OPERATOR, 'PUT', `/services/${conn.serviceId}/invoker-disclosure`, {
      groupIds: [localG, dirG], handleDisclosed: false, subjectMode: 'pairwise', stepUpToken: stepUp.token,
    });
    expect(wid.status).toBe(200);

    // Seed stale directory sync state for scim:${idpId}.
    await pool.query(
      `INSERT INTO directory_sync_state (provider, last_success_at, staleness_threshold_hours)
       VALUES ($1, NOW() - INTERVAL '10 hours', 1)
       ON CONFLICT (provider) DO UPDATE SET last_success_at = EXCLUDED.last_success_at, staleness_threshold_hours = 1`,
      [`scim:${idpId}`],
    );

    const created = await call(OWNER, 'POST', '/tasks', {
      title: `RS2 Pull ${tag()}`,
      description: 'pull statement drill',
      status: 'todo',
      project: PROJECT_ID,
      executionProfile: { serviceId: conn.serviceId, unitRef: 'unit.deploy', descriptorVersion: 1, unitInputs: { env: 'prod' } },
      autoStart: true,
    });
    if (created.status !== 201) throw new Error(`create ${created.status}: ${created.text}`);
    const T = String(created.json.task.id);

    // Concealed 404 for wrong callers (OTHERC, OWNER human, OTHER human) and for parked todo tasks.
    for (const wrong of [OTHERC, OWNER, OTHER]) {
      expect((await call(wrong, 'POST', `/tasks/${T}/invoker-assertion`, {})).status).toBe(404);
    }

    // Happy pull as execution Connector with TTL clamp > 300.
    const pulled = await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, { ttlSeconds: 999 }, { 'X-Request-Id': 'req-s2-1' });
    if (pulled.status !== 200) throw new Error(`pull ${pulled.status}: ${pulled.text}`);
    expect(pulled.json.typ).toBe(INVOKER_ASSERTION_TYP);
    const { header, claims } = verifyJwsWithJwks(pulled.json.assertion, jwks);
    expect(header).toMatchObject({ alg: 'EdDSA', typ: INVOKER_ASSERTION_TYP });
    expect(claims.aud).toBe(conn.serviceId);
    expect(claims.sub).not.toBe(OWNER.principalId);
    expect(claims.sub).toMatch(/^gw_sub_[a-f0-9]{32}$/);
    expect(claims.hdl).toBeUndefined();
    expect(claims.grp).toEqual([localG, dirG].map((g) => g.toLowerCase()).sort());
    expect(claims.gsrc).toEqual({ [localG.toLowerCase()]: 'local', [dirG.toLowerCase()]: 'directory' });
    expect(claims.dstale).toBe(true);
    expect(claims.bas).toBe('armed');
    expect(claims.rty).toBe(0);
    expect(claims.tsk).toBe(T.toLowerCase());
    expect(claims.unit).toEqual({ ref: 'unit.deploy', dv: 1 });
    expect(claims.inh).toBe(canonicalUnitInputsHash({ env: 'prod' }));
    expect(claims.nce).toBe('req-s2-1');
    expect(claims.run).toBeUndefined();
    expect(claims.exp - claims.iat).toBe(300);

    // Emitted jti persisted in knowledge_assertion_jti.
    const jtiRows = (await pool.query('SELECT jti, source_id::text FROM knowledge_assertion_jti WHERE jti = $1', [claims.jti])).rows;
    expect(jtiRows).toHaveLength(1);
    expect(jtiRows[0].source_id).toBe(conn.serviceId);

    // Fresh directory sync flips dstale -> false, and claiming in_progress populates run claim.
    await pool.query(`UPDATE directory_sync_state SET last_success_at = NOW() WHERE provider = $1`, [`scim:${idpId}`]);
    const claimed = await call(conn, 'POST', `/tasks/${T}/claim`, {});
    expect(claimed.status).toBe(200);
    const started = await call(OWNER, 'PATCH', `/tasks/${T}`, { status: 'in-progress' });
    if (started.status !== 200) throw new Error(`start ${started.status}: ${started.text}`);
    const claimedPull = await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, { runId: 'run-live-1' });
    expect(claimedPull.status).toBe(200);
    expect(claimedPull.json.claims.dstale).toBe(false);
    expect(claimedPull.json.claims.run).toBe('run-live-1');

    // Audit & timeline privacy: no JWS tokens, no Group IDs, no raw human handle in system invoker entries.
    const ownerRow = (await pool.query('SELECT handle FROM principals WHERE id = $1::uuid', [OWNER.principalId])).rows[0];
    const streamRows = (await pool.query(
      `SELECT event_type, content, metadata FROM task_stream_entries WHERE task_id = $1::uuid AND event_type LIKE 'invoker.%'`,
      [T],
    )).rows;
    expect(streamRows.length).toBeGreaterThanOrEqual(2);
    const auditRows = (await pool.query(
      `SELECT action, metadata FROM audit_events WHERE resource_id = $1 AND action LIKE 'invoker.%'`,
      [T],
    )).rows;
    const serialized = JSON.stringify({ streamRows, auditRows });
    expect(serialized).not.toContain('eyJ');
    expect(serialized).not.toContain(localG.toLowerCase());
    expect(serialized).not.toContain(dirG.toLowerCase());
    expect(serialized).not.toContain(String(ownerRow.handle));

    // MCP parity: relayhall_task_invoker_assertion_get & relayhall_service_invoker_disclosure_get.
    const mcpAssertion = await callMcp(conn, 'relayhall_task_invoker_assertion_get', { task: T, runId: 'run-mcp-1', ttlSeconds: 90 });
    expect(mcpAssertion.isError).toBe(false);
    expect(mcpAssertion.payload.claims.run).toBe('run-mcp-1');
    expect(mcpAssertion.payload.claims.exp - mcpAssertion.payload.claims.iat).toBe(90);
    const mcpDisclosure = await callMcp(conn, 'relayhall_service_invoker_disclosure_get', { serviceId: conn.serviceId });
    expect(mcpDisclosure.isError).toBe(false);
    expect(mcpDisclosure.payload.invokerDisclosure.subjectMode).toBe('pairwise');
    expect(mcpDisclosure.payload.invokerDisclosure.groupIds.sort()).toEqual([localG, dirG].sort());
  });

  it('enforces the full A-9 staleness matrix, no-op preservation, B-arm takeover, Shepherd non-escalation, and A-3 introspection reasons', async () => {
    const conn = await makeConnector(OWNER, 's2-a9', UNIT_DESC);
    const conn2 = await makeConnector(OWNER, 's2-a9-other', UNIT_DESC);
    for (const svcId of [conn.serviceId, conn2.serviceId]) {
      await pool.query(
        `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, owner_principal_id, updated_by_principal_id)
         VALUES ($1::uuid, TRUE, 'everyone', $2::uuid, $2::uuid)
         ON CONFLICT (service_id) DO UPDATE SET is_enabled = TRUE, audience_mode = 'everyone'`,
        [svcId, OWNER.principalId],
      );
    }
    for (const pId of [OWNER.principalId, OTHER.principalId]) {
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
         VALUES ('principal', $1::uuid, 'service', $2::uuid, 'invoke', $3::uuid) ON CONFLICT DO NOTHING`,
        [pId, conn.serviceId, OWNER.principalId],
      );
    }
    const grp = await makeGroup('s2-a9-grp');
    await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1::uuid, $2::uuid, 'local')`, [grp, OWNER.principalId]);
    const stepUp = await stepUpService.mint(OPERATOR.principalId, 'service.invoker_disclosure.widen', conn.serviceId, 'password');
    await call(OPERATOR, 'PUT', `/services/${conn.serviceId}/invoker-disclosure`, {
      groupIds: [grp], subjectMode: 'pairwise', stepUpToken: stepUp.token,
    });

    // Grant OTHER write access on PROJECT_ID + Shepherd role for testing cross-person edits.
    for (const verb of ['read', 'write']) {
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
         VALUES ('principal', $1::uuid, 'project', $2::uuid, $3, $4::uuid) ON CONFLICT DO NOTHING`,
        [OTHER.principalId, PROJECT_ID, verb, OWNER.principalId],
      );
    }

    const created = await call(OWNER, 'POST', '/tasks', {
      title: `RS2 A9 ${tag()}`,
      description: 'staleness matrix',
      status: 'todo',
      project: PROJECT_ID,
      executionProfile: { serviceId: conn.serviceId, unitRef: 'unit.deploy', descriptorVersion: 1, unitInputs: { env: 'stage' } },
      autoStart: true,
    });
    if (created.status !== 201) throw new Error(`create2 ${created.status}: ${created.text}`);
    const T = String(created.json.task.id);
    expect((await call(OWNER, 'PATCH', `/tasks/${T}/roles`, { shepherdPrincipalId: SHEP.principalId })).status).toBe(200);

    // Initial pull succeeds; Task detail says invokerStale is falsy.
    const getClean = await call(OWNER, 'GET', `/tasks/${T}`);
    expect(getClean.status).toBe(200);
    expect(getClean.json.task.invokerStale).toBeFalsy();
    const pull1 = await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, {});
    expect(pull1.status).toBe(200);
    const token1 = String(pull1.json.assertion);

    // Non-Connector cannot introspect (403 CONNECTOR_REQUIRED).
    const badIntrospect = await call(OWNER, 'POST', '/assertions/invoker/introspect', { assertion: token1 });
    expect([badIntrospect.status, badIntrospect.json?.code]).toEqual([403, 'CONNECTOR_REQUIRED']);

    // Valid token1 is active: true; other Connector gets active: false (no reason); tampered gets active: false.
    expect((await call(conn, 'POST', '/assertions/invoker/introspect', { assertion: token1 })).json).toMatchObject({ active: true });
    expect((await call(conn2, 'POST', '/assertions/invoker/introspect', { assertion: token1 })).json).toEqual({ success: true, active: false });
    expect((await call(conn, 'POST', '/assertions/invoker/introspect', { assertion: `${token1.slice(0, -3)}xxx` })).json).toEqual({ success: true, active: false });

    // No-op PATCH keeps invokerStale falsy and A's statement valid.
    const noopPatch = await call(OTHER, 'PATCH', `/tasks/${T}`, { description: 'comment update only' });
    expect(noopPatch.status).toBe(200);
    expect((await call(OWNER, 'GET', `/tasks/${T}`)).json.task.invokerStale).toBeFalsy();
    expect((await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, {})).status).toBe(200);

    // Account B edits executionProfile.unitInputs via PATCH -> invokerStale=true, invoker.stale timeline entry, pull 409 INVOKER_STALE, introspect INVOKER_STALE!
    const bEdit = await call(OTHER, 'PATCH', `/tasks/${T}`, {
      executionProfile: { serviceId: conn.serviceId, unitRef: 'unit.deploy', descriptorVersion: 1, unitInputs: { env: 'prod-override' } },
    });
    expect(bEdit.status).toBe(200);
    expect((await call(OWNER, 'GET', `/tasks/${T}`)).json.task.invokerStale).toBe(true);
    const staleStream = (await pool.query(
      `SELECT event_type, metadata FROM task_stream_entries WHERE task_id = $1::uuid AND event_type = 'invoker.stale'`,
      [T],
    )).rows;
    expect(staleStream).toHaveLength(1);
    const stalePull = await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, {});
    expect([stalePull.status, stalePull.json?.code]).toEqual([409, 'INVOKER_STALE']);
    expect((await call(conn, 'POST', '/assertions/invoker/introspect', { assertion: token1 })).json).toMatchObject({
      active: false,
      reason: 'INVOKER_STALE',
    });

    // Automated Shepherd re-arms after B's edit -> delegated to SHEP's owner (not retry, never A's prior snapshot); then A re-arms -> new hash, fresh token.
    expect((await call(SHEP, 'POST', `/tasks/${T}/rearm`, {})).status).toBe(200);
    expect((await provenanceOf(T)).basis).toBe('delegated');
    expect((await call(OWNER, 'POST', `/tasks/${T}/arm`, {})).status).toBe(200);
    const pull2 = await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, {});
    expect(pull2.status).toBe(200);
    expect(pull2.json.claims.inh).toBe(canonicalUnitInputsHash({ env: 'prod-override' }));

    // Account B arms -> sub flips to B's pairwise subject.
    expect((await call(OTHER, 'POST', `/tasks/${T}/arm`, {})).status).toBe(200);
    const pullB = await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, {});
    expect(pullB.status).toBe(200);
    expect(pullB.json.claims.sub).not.toBe(pull1.json.claims.sub);

    // Re-arm as OWNER and verify remaining A-9 staleness fields (unitRef, descriptorVersion) + A-3 introspect reasons:
    expect((await call(OWNER, 'POST', `/tasks/${T}/arm`, {})).status).toBe(200);
    const pull3 = await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, {});
    expect(pull3.status).toBe(200);
    const token3 = String(pull3.json.assertion);

    // DISCLOSED_GROUP_REMOVED when group membership disappears:
    await pool.query(`DELETE FROM group_members WHERE group_id = $1::uuid AND account_principal_id = $2::uuid`, [grp, OWNER.principalId]);
    expect((await call(conn, 'POST', '/assertions/invoker/introspect', { assertion: token3 })).json).toMatchObject({
      active: false,
      reason: 'DISCLOSED_GROUP_REMOVED',
    });

    // TASK_DISARMED when parked:
    expect((await call(OWNER, 'POST', `/tasks/${T}/park`, {})).status).toBe(200);
    expect((await call(conn, 'POST', '/assertions/invoker/introspect', { assertion: token3 })).json).toMatchObject({
      active: false,
      reason: 'TASK_DISARMED',
    });

    // Re-arm then REASSIGNED when moved to conn2:
    expect((await call(OWNER, 'POST', `/tasks/${T}/arm`, {})).status).toBe(200);
    const pull4 = await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, {});
    expect(pull4.status).toBe(200);
    const token4 = String(pull4.json.assertion);
    await pool.query(`UPDATE tasks SET execution_service_id = $2::uuid WHERE id = $1::uuid`, [T, conn2.serviceId]);
    expect((await call(conn, 'POST', '/assertions/invoker/introspect', { assertion: token4 })).json).toMatchObject({
      active: false,
      reason: 'REASSIGNED',
    });
    const reassignedPull = await call(conn2, 'POST', `/tasks/${T}/invoker-assertion`, {});
    expect([reassignedPull.status, reassignedPull.json?.code]).toEqual([409, 'INVOKER_STALE']);

    // Direct DB mutations on unitRef & descriptorVersion -> 409 INVOKER_STALE on pull.
    await pool.query(`UPDATE tasks SET execution_service_id = $2::uuid WHERE id = $1::uuid`, [T, conn.serviceId]);
    expect((await call(OWNER, 'POST', `/tasks/${T}/arm`, {})).status).toBe(200);
    await setInputs(T, { env: 'prod-override' }); // unitRef change check next:
    await pool.query(
      `UPDATE tasks SET execution_profile = execution_profile || '{"unitRef":"unit.other"}'::jsonb WHERE id = $1::uuid`,
      [T],
    );
    expect([
      (await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, {})).status,
      (await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, {})).json?.code,
    ]).toEqual([409, 'INVOKER_STALE']);
    expect((await call(OWNER, 'POST', `/tasks/${T}/arm`, {})).status).toBe(200);
    await pool.query(`UPDATE tasks SET execution_descriptor_version = 99 WHERE id = $1::uuid`, [T]);
    expect((await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, {})).json?.code).toBe('INVOKER_STALE');

    // INVOKER_DISABLED when invoking Account (OTHER) is disabled -> 409 INVOKER_DISABLED on pull & reason INVOKER_DISABLED on introspect:
    expect((await call(OTHER, 'POST', `/tasks/${T}/arm`, {})).status).toBe(200);
    const pull5 = await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, {});
    expect(pull5.status).toBe(200);
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1::uuid`, [OTHER.principalId]);
    try {
      const disabledPull = await call(conn, 'POST', `/tasks/${T}/invoker-assertion`, {});
      expect([disabledPull.status, disabledPull.json?.code]).toEqual([409, 'INVOKER_DISABLED']);
      expect((await call(conn, 'POST', '/assertions/invoker/introspect', { assertion: pull5.json.assertion })).json).toMatchObject({
        active: false,
        reason: 'INVOKER_DISABLED',
      });
    } finally {
      await pool.query(`UPDATE principals SET status = 'active' WHERE id = $1::uuid`, [OTHER.principalId]);
    }

    // EXPIRED when token exp + skew is in the past:
    const expiredSigned = await signInvokerAssertion({
      issuer: origin,
      serviceId: conn.serviceId,
      invokerPrincipalId: OWNER.principalId,
      subjectMode: 'pairwise',
      handleDisclosed: false,
      groupIds: [],
      groupSources: {},
      directoryStale: false,
      basis: 'armed',
      invokedAt: new Date(Date.now() - 120_000),
      retryCount: 0,
      taskId: T,
      snapshot: { serviceId: conn.serviceId, unitRef: 'unit.other', descriptorVersion: 99, inputsHash: canonicalUnitInputsHash({ env: 'prod-override' }) },
      nonce: 'expired-nonce',
      ttlSeconds: 1,
      queryable: pool,
    });
    // Backdate claims.exp by resigning isn't needed if we overwrite exp? Instead verify tampered vs signed:
    // Re-sign an expired token with the same test key via jsonwebtoken-free Ed25519 signing:
    const expHeader = Buffer.from(JSON.stringify(expiredSigned.header)).toString('base64url');
    const expClaims = Buffer.from(JSON.stringify({ ...expiredSigned.claims, exp: Math.floor(Date.now() / 1000) - 60 })).toString('base64url');
    const { keys, activeKeyId } = require('../services/KnowledgeAssertionSigner').assertionKeyset();
    const sig = crypto.sign(null, Buffer.from(`${expHeader}.${expClaims}`, 'utf8'), keys.get(activeKeyId)).toString('base64url');
    expect((await call(conn, 'POST', '/assertions/invoker/introspect', { assertion: `${expHeader}.${expClaims}.${sig}` })).json).toMatchObject({
      active: false,
      reason: 'EXPIRED',
    });

    // INVOKER_NONE for a parentless / Group-owned Connector invocation:
    const grpOwnedConn = await makeConnector(OWNER, 's2-grp-owned', UNIT_DESC);
    await pool.query(
      `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, owner_principal_id, updated_by_principal_id)
       VALUES ($1::uuid, TRUE, 'everyone', $2::uuid, $2::uuid)
       ON CONFLICT (service_id) DO UPDATE SET is_enabled = TRUE, audience_mode = 'everyone'`,
      [grpOwnedConn.serviceId, OWNER.principalId],
    );
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1::uuid, 'service', $2::uuid, 'invoke', $1::uuid) ON CONFLICT DO NOTHING`,
      [OWNER.principalId, grpOwnedConn.serviceId],
    );
    const groupConnector = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status) VALUES ('service', $1, $1, 'active') RETURNING id`,
      [`rs2-unowned-${tag()}`],
    )).rows[0].id);
    const grpTask = await call(OWNER, 'POST', '/tasks', {
      title: `RS2 GrpConn ${tag()}`,
      description: 'group conn',
      status: 'todo',
      project: PROJECT_ID,
      executionProfile: { serviceId: grpOwnedConn.serviceId, unitRef: 'unit.deploy', descriptorVersion: 1, unitInputs: { env: 'x' } },
    });
    expect(grpTask.status).toBe(201);
    const GT = String(grpTask.json.task.id);
    await pool.query(`UPDATE tasks SET auto_start = TRUE WHERE id = $1::uuid`, [GT]);
    const invClient = await pool.connect();
    try {
      await invClient.query('BEGIN');
      await recordInvocation(invClient, { taskId: GT, act: 'arm', actorPrincipalId: groupConnector });
      await invClient.query('COMMIT');
    } finally {
      invClient.release();
    }
    const nonePull = await call(grpOwnedConn, 'POST', `/tasks/${GT}/invoker-assertion`, {});
    expect([nonePull.status, nonePull.json?.code]).toEqual([409, 'INVOKER_NONE']);
  });
});

// ─────────────────────────────── (F) Fail-closed secret (000e2b11) ───────────

describe('(F) Fail-closed pairwise subject derivation in production (Report 000e2b11)', () => {
  it('refuses pairwise assertion signing with 503 GATEWAY_ISOLATION_SECRET_UNCONFIGURED when secret is missing in production', async () => {
    const conn = await makeConnector(OWNER, 's2-fail-closed');
    const created = await call(OWNER, 'POST', '/tasks', {
      title: `RS2 FailClosed ${tag()}`,
      description: 'fail closed',
      status: 'todo',
      project: PROJECT_ID,
      executionProfile: { serviceId: conn.serviceId, options: {} },
      autoStart: true,
    });
    if (created.status !== 201) throw new Error(`create2 ${created.status}: ${created.text}`);
    const T = String(created.json.task.id);

    const saved = {
      NODE_ENV: process.env.NODE_ENV,
      RELAYHALL_GATEWAY_ISOLATION_SECRET: process.env.RELAYHALL_GATEWAY_ISOLATION_SECRET,
      RELAYHALL_CREDENTIAL_KEYS: process.env.RELAYHALL_CREDENTIAL_KEYS,
      JWT_SECRET: process.env.JWT_SECRET,
    };
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.RELAYHALL_GATEWAY_ISOLATION_SECRET;
      delete process.env.RELAYHALL_CREDENTIAL_KEYS;
      delete process.env.JWT_SECRET;
      resetKnowledgeAssertionKeysetCache();

      expect(() => assertInvokerPairwiseSecretConfigured()).toThrow(
        expect.objectContaining({ status: 503, code: 'GATEWAY_ISOLATION_SECRET_UNCONFIGURED' }),
      );
      await expect(
        invokerAssertionService.pullInvokerAssertion({
          taskId: T,
          callerPrincipalId: conn.principalId,
          issuer: origin,
          auditActor: { principalId: conn.principalId, handle: conn.slug, authMethod: 'api_key' },
        }),
      ).rejects.toMatchObject({ status: 503, code: 'GATEWAY_ISOLATION_SECRET_UNCONFIGURED' });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetKnowledgeAssertionKeysetCache();
    }
  });
});
