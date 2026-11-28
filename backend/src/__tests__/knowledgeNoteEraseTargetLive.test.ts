/**
 * THE `knowledge.note_erase` TARGET, LIVE (note erase design v1.4, ratified by
 * owner ruling E794 with the answers of E785 and E786; section 8 tests 2, 3,
 * 4, 5, 7, 8, 9, 10, 11 and 14 against a REAL PostgreSQL, through the
 * production router and the MCP ingress). The pure halves (the census rows,
 * the producer predicate, the canonical receipt form) are
 * `knowledgeNoteErase.test.ts`.
 *
 * It writes principals, credentials, sessions, a project and tasks, services,
 * descriptor versions, access profiles, knowledge write-audit rows, approvals
 * and their audit. It refuses any database but a local disposable one whose
 * name says so (or the CI service database); `npm run test:note-erase-target`
 * runs it and the full tier runs it with RELAYHALL_LIVE_REQUIRED.
 *
 * The note's owner is proven from the core's own write audit, so a "note" here
 * is a committed outcome row of `knowledge_write_audit` (what the write door
 * writes after a source commits); nothing is dialed, and a spy on the dial
 * client proves the decide never dials.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import crypto from 'crypto';
import http from 'http';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL || process.env.TEST_DATABASE_URL || '';
const HAS_LIVE_DB = requireLiveDatabase('knowledgeNoteEraseTargetLive', TEST_DB_URL);
if (HAS_LIVE_DB) {
  const parsed = new URL(TEST_DB_URL);
  Object.assign(process.env, {
    DATABASE_URL: TEST_DB_URL, DB_HOST: parsed.hostname || '127.0.0.1', DB_PORT: parsed.port || '5432',
    DB_NAME: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
    DB_USER: decodeURIComponent(parsed.username || 'postgres'), DB_PASSWORD: decodeURIComponent(parsed.password || 'postgres'),
  });
}
Object.assign(process.env, {
  NODE_ENV: 'test', AUTH_DEV_STUB: 'false', RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex'),
});
const ASSERTION_KEYS = JSON.stringify({
  'ne-live': (crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64'),
});
// The suite files many requests from a handful of filers: the shared request quota is lifted for it.
process.env.RELAYHALL_APPROVAL_QUOTA_PENDING = '10000';
process.env.RELAYHALL_APPROVAL_QUOTA_DAILY = '10000';
process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = ASSERTION_KEYS;
process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'ne-live';
process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ 'nh-live': crypto.randomBytes(32).toString('base64') });
process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'nh-live';
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 21).toString('base64') });
process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper';

const describeLive = HAS_LIVE_DB ? describe : describe.skip;

const express = require('express');
const jwt = require('jsonwebtoken');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { knowledgeAssertionJwks, resetKnowledgeAssertionKeysetCache, ERASURE_ORDER_TYP } = require('../services/KnowledgeAssertionSigner');
const { sealKnowledgeHandle } = require('../services/KnowledgeHandleSealer');
const { normalizeKnowledgeFilter } = require('../services/KnowledgeV2');
const { DOCUMENT_PROPOSAL_CREATE_MARKER } = require('../services/KnowledgeWriteAuditService');
const dialClient = require('../services/KnowledgeDialClient');
const writeExecutor = require('../services/KnowledgeWriteExecutor');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const {
  GOVERNOR_PROPOSAL_TITLES_RESIDUAL, NOTE_ERASE_TARGET, pythonCanonicalJson, receiptIdOf,
} = require('../services/KnowledgeNoteEraseChangeTargets');

jest.setTimeout(300_000);

const tag = (): string => crypto.randomBytes(5).toString('hex');
const sha256 = (value: string): string => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const parseJson = (value: unknown): any => (typeof value === 'string' ? JSON.parse(value) : value);
const SYSTEM_ACTOR = { handle: 'note-erase-suite', authMethod: 'system' as const };
// Sentinels planted to be searched for (test 5): the reason text, raw refs, a handle, a digest list.
const REASON_SENTINEL = `reasonsentinel${crypto.randomBytes(4).toString('hex')}`;
const REASON = `Note erasure drill ${REASON_SENTINEL}: the note holds data that must not be kept.`;
const DIGEST_SENTINEL = crypto.randomBytes(32).toString('hex');

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Caller { label: string; principalId: string; accountId: string; headers: Record<string, string>; token?: string }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, route: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const headers: Record<string, string> = { ...who.headers, ...extra };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${origin}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, json, text };
}

async function mcp(who: Caller, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${who.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await response.text());
  return { text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json)), isError: Boolean(json?.result?.isError) || Boolean(json?.error) };
}

async function person(label: string, role: string): Promise<Caller> {
  const handle = label === 'root' ? 'root' : `ne-${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, role, status) VALUES ('human', $1, $1, $2, 'active')
     ON CONFLICT (handle) DO UPDATE SET role = EXCLUDED.role, status = 'active', legacy_identity = FALSE RETURNING id`,
    [handle, role])).rows[0].id);
  const session = await loginSessionService.mint({ principalId: id });
  return { label, principalId: id, accountId: id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` } };
}

async function delegated(label: string, kind: 'service' | 'agent', parent: Caller, scopes: string[],
  objects: unknown, boundTaskId: string | null = null): Promise<Caller> {
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ($1, $2, $2, 'active', $3, $4, $5::jsonb) RETURNING id`,
    [kind, `ne-${label}-${tag()}`, parent.principalId, boundTaskId, JSON.stringify({ scopes: 'parent', objects })])).rows[0].id);
  const issued = await principalService.issueCredential({ principalId: id, scopes, label: `ne-${tag()}`, transport: 'any' }, SYSTEM_ACTOR);
  return { label, principalId: id, accountId: parent.accountId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

/** The owner on the break-glass dashboard token (authMethod dashboard_jwt): a login, but no stored session. */
function onDashboardJwt(who: Caller, handle: string): Caller {
  const token = jwt.sign({ v: 2, sub: who.principalId, handle, kind: 'human' }, process.env.JWT_SECRET, { expiresIn: '10m' });
  return { ...who, label: `${who.label}-jwt`, headers: { Authorization: `Bearer ${token}` } };
}

async function handleOf(principalId: string): Promise<string> {
  return String((await pool.query('SELECT handle FROM principals WHERE id = $1', [principalId])).rows[0].handle);
}

/** A v2 dynamic-opaque knowledge source; `erasure` declares native note erasure. */
async function makeSource(label: string, erasure: boolean): Promise<string> {
  const id = String((await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode, knowledge_query_endpoint, knowledge_get_endpoint,
                           knowledge_claims_mode, knowledge_subject_mode, knowledge_core_credential_ref, current_descriptor_version)
     VALUES ($1, $1, '', 'service', 'published', 'direct', $2, $2, 'asserted', 'pairwise', 'ne-source/core', 1) RETURNING id`,
    [`ne-${label}-${tag()}`, 'https://source.invalid/search'])).rows[0].id);
  const descriptor = {
    options: [],
    knowledgeSource: {
      classes: [{ key: 'notes', content: 'docs' }], compartments: [], protocol_version: 2, compartment_mode: 'dynamic-opaque',
      categories: ['notes:note'], write: { protocol_version: 1, kinds: ['note'] },
      ...(erasure ? { erasure: { protocol_version: 1, kinds: ['note'] } } : {}),
    },
  };
  await pool.query(
    'INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2::jsonb, $3)',
    [id, JSON.stringify(descriptor), sha256(JSON.stringify(descriptor))]);
  return id;
}

/** Read on the given sources for one Account (an access profile with a service selector). */
async function readSources(principalId: string, ids: string[]): Promise<void> {
  const profileId = String((await pool.query('INSERT INTO access_profiles (name, description) VALUES ($1, $2) RETURNING id',
    [`ne-sources-${tag()}`, 'note erase suite'])).rows[0].id);
  const versionId = String((await pool.query(
    'INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id', [profileId])).rows[0].id);
  await pool.query(
    `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs) VALUES ($1, 'service', 'exact', $2::uuid[], ARRAY['read'])`,
    [versionId, ids]);
  await pool.query('UPDATE access_profiles SET published_version_id = $1 WHERE id = $2', [versionId, profileId]);
  await pool.query(`INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'principal', $2)`, [profileId, principalId]);
}

const COMPARTMENT = crypto.randomUUID();
/** One committed note in the core's write audit (the row the write door writes after a source commits). */
async function commitNote(accountId: string, sourceId: string, ref: string, outcome = 'committed'): Promise<string> {
  const refSha = sha256(ref);
  await pool.query(
    `INSERT INTO knowledge_write_audit (audit_ref, phase, op, outcome, acting_principal_id, account_principal_id, source_id, compartment, ref_sha256, content_sha256)
     VALUES ($1, 'outcome', 'commit', $2, $3, $3, $4, $5, $6, $7)`,
    [`ka_${crypto.randomBytes(16).toString('hex')}`, outcome, accountId, sourceId, COMPARTMENT, refSha, sha256(`${ref}:content`)]);
  return refSha;
}

let noteCounter = 0;
const newRef = (): string => `note/${crypto.randomBytes(16).toString('hex')}-${(noteCounter += 1)}`;

async function fileBearer(who: Caller, sourceId: string, change: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<Answer> {
  return call(who, 'POST', '/delegation/access-requests', { kind: 'change', reason: REASON, targetType: NOTE_ERASE_TARGET, targetId: sourceId, change, ...extra });
}
async function fileSession(who: Caller, sourceId: string, change: Record<string, unknown>): Promise<Answer> {
  return call(who, 'POST', '/approvals/requests', { kind: 'change', reason: REASON, targetType: NOTE_ERASE_TARGET, targetId: sourceId, change });
}
async function filed(answer: Answer): Promise<string> {
  expect({ status: answer.status, code: answer.json?.code ?? null }).toEqual({ status: 202, code: null });
  return String(answer.json.approval.id);
}
async function decide(who: Caller, approvalId: string, decision: 'approve' | 'deny' = 'approve', withStepUp = true): Promise<Answer> {
  const body: Record<string, unknown> = {};
  if (withStepUp) body.stepUpToken = (await stepUpService.mint(who.principalId, 'approval.decide', approvalId, 'password')).token;
  return call(who, 'POST', `/approvals/${approvalId}/${decision}`, body);
}
async function approvalRow(id: string): Promise<any> {
  return (await pool.query('SELECT * FROM approvals WHERE id = $1', [id])).rows[0];
}
async function orderAudit(approvalId: string): Promise<any[]> {
  return (await pool.query(`SELECT metadata FROM audit_events WHERE action = 'knowledge.note.erasure.order' AND metadata->>'approvalId' = $1`, [approvalId])).rows
    .map((row: any) => parseJson(row.metadata));
}

let ROOT: Caller; let ADMIN: Caller; let ADMIN_TWO: Caller; let OWNER: Caller; let OTHER: Caller; let VIEWER_OWNER: Caller;
let OWNER_CONN: Caller; let OWNER_AGENT: Caller; let OTHER_CONN: Caller;
let ADMIN_CONN_REACH: Caller; let ADMIN_CONN_NO_REACH: Caller; let ADMIN_CONN_NO_SCOPE: Caller; let ADMIN_AGENT: Caller;
let SOURCE: string; let SOURCE_TWO: string; let UNSUPPORTED: string;

beforeAll(async () => {
  if (!HAS_LIVE_DB) return;
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ROOT = await person('root', 'admin');
  ADMIN = await person('admin', 'operator');
  ADMIN_TWO = await person('admin-two', 'operator');
  OWNER = await person('owner', 'editor');
  OTHER = await person('other', 'editor');
  VIEWER_OWNER = await person('viewer-owner', 'viewer');
  SOURCE = await makeSource('source', true);
  SOURCE_TWO = await makeSource('source-two', true);
  UNSUPPORTED = await makeSource('unsupported', false);
  for (const who of [OWNER, OTHER, VIEWER_OWNER]) await readSources(who.principalId, [SOURCE, SOURCE_TWO, UNSUPPORTED]);
  OWNER_CONN = await delegated('owner-conn', 'service', OWNER, ['knowledge-contents:read', 'tasks:read', 'reports:read'], 'parent');
  OTHER_CONN = await delegated('other-conn', 'service', OTHER, ['knowledge-contents:read', 'tasks:read'], 'parent');
  const project = await call(OWNER, 'POST', '/projects', { name: `ne-project-${tag()}` });
  const task = await call(OWNER, 'POST', '/tasks', { title: `ne-task-${tag()}`, status: 'todo', project: project.json.project.id });
  OWNER_AGENT = await delegated('owner-agent', 'agent', OWNER_CONN, ['knowledge-contents:read'], 'parent', String(task.json.task.id));
  const adminRule = (id: string) => [{ resourceType: 'service', selectorForm: 'exact', selectorIds: [id], verbs: ['admin'] }];
  ADMIN_CONN_REACH = await delegated('admin-reach', 'service', ADMIN, ['services:admin', 'knowledge-contents:read', 'tasks:read'], adminRule(SOURCE));
  ADMIN_CONN_NO_REACH = await delegated('admin-no-reach', 'service', ADMIN, ['services:admin', 'knowledge-contents:read'], adminRule(SOURCE_TWO));
  ADMIN_CONN_NO_SCOPE = await delegated('admin-no-scope', 'service', ADMIN, ['principals:admin', 'knowledge-contents:read'], adminRule(SOURCE));
  const adminProject = await call(ADMIN, 'POST', '/projects', { name: `ne-admin-project-${tag()}` });
  const adminTask = await call(ADMIN, 'POST', '/tasks', { title: `ne-admin-task-${tag()}`, status: 'todo', project: adminProject.json.project.id });
  ADMIN_AGENT = await delegated('admin-agent', 'agent', ADMIN_CONN_REACH, ['knowledge-contents:read'], adminRule(SOURCE), String(adminTask.json.task.id));
  for (const who of [OWNER_CONN, ADMIN_CONN_REACH]) {
    const brief = await call(who, 'POST', '/principals/me/brief', {});
    expect({ who: who.label, status: brief.status }).toEqual({ who: who.label, status: 200 });
  }
});

afterAll(async () => {
  if (!HAS_LIVE_DB) return;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describeLive('test 2: who files (the owner arm and the administrator arm)', () => {
  it('the owner session, its Connector and its Agent file on the owner arm', async () => {
    for (const who of [OWNER, OWNER_CONN, OWNER_AGENT]) {
      const sha = await commitNote(OWNER.accountId, SOURCE, newRef());
      const answer = who === OWNER ? await fileSession(who, SOURCE, { refSha256: sha }) : await fileBearer(who, SOURCE, { refSha256: sha });
      const id = await filed(answer);
      const spec = parseJson((await approvalRow(id)).change_spec);
      expect({ who: who.label, arm: spec.before.filingArm, owner: spec.before.ownerAccountId, requested: spec.requested })
        .toEqual({ who: who.label, arm: 'owner', owner: OWNER.accountId, requested: { erase: true, refSha256: sha } });
    }
  });

  it('another ordinary Account is answered 404 byte-identical to an absent ref', async () => {
    const sha = await commitNote(OWNER.accountId, SOURCE, newRef());
    const absent = await fileBearer(OTHER_CONN, SOURCE, { refSha256: sha256(`absent-${tag()}`) });
    const notYours = await fileBearer(OTHER_CONN, SOURCE, { refSha256: sha });
    const notYoursSession = await fileSession(OTHER, SOURCE, { refSha256: sha });
    expect(absent.status).toBe(404);
    expect(absent.json.code).toBe('TARGET_NOT_FOUND');
    expect(notYours.text).toBe(absent.text);
    expect(notYoursSession.text).toBe(absent.text);
  });

  it('an administrator Connector WITHOUT admin reach on the source (holding services:admin) is the same 404', async () => {
    const sha = await commitNote(OWNER.accountId, SOURCE, newRef());
    const absent = await fileBearer(ADMIN_CONN_NO_REACH, SOURCE, { refSha256: sha256(`absent-${tag()}`) });
    const noReach = await fileBearer(ADMIN_CONN_NO_REACH, SOURCE, { refSha256: sha });
    expect([noReach.status, noReach.json.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    expect(noReach.text).toBe(absent.text);
  });

  it('an administrator Connector WITH admin reach but WITHOUT services:admin is the same 404', async () => {
    const sha = await commitNote(OWNER.accountId, SOURCE, newRef());
    const absent = await fileBearer(ADMIN_CONN_NO_SCOPE, SOURCE, { refSha256: sha256(`absent-${tag()}`) });
    const noScope = await fileBearer(ADMIN_CONN_NO_SCOPE, SOURCE, { refSha256: sha });
    expect([noScope.status, noScope.json.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    expect(noScope.text).toBe(absent.text);
  });

  it('an administrator with reach files on its session and on its Connector; an Agent under it never does', async () => {
    for (const who of [ADMIN, ADMIN_CONN_REACH]) {
      const sha = await commitNote(OWNER.accountId, SOURCE, newRef());
      const id = await filed(who === ADMIN ? await fileSession(who, SOURCE, { refSha256: sha }) : await fileBearer(who, SOURCE, { refSha256: sha }));
      expect(parseJson((await approvalRow(id)).change_spec).before.filingArm).toBe('administrator');
    }
    const sha = await commitNote(OWNER.accountId, SOURCE, newRef());
    const agent = await fileBearer(ADMIN_AGENT, SOURCE, { refSha256: sha });
    expect([agent.status, agent.json.code]).toEqual([404, 'TARGET_NOT_FOUND']);
  });

  it("a ref sha whose write audit names two Accounts is 404; a commit_unverified write proves the owner", async () => {
    const ref = newRef();
    const sha = await commitNote(OWNER.accountId, SOURCE, ref);
    await commitNote(OTHER.accountId, SOURCE, ref);
    const two = await fileSession(OWNER, SOURCE, { refSha256: sha });
    expect([two.status, two.json.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    const unverified = await commitNote(OWNER.accountId, SOURCE, newRef(), 'commit_unverified');
    await filed(await fileSession(OWNER, SOURCE, { refSha256: unverified }));
  });

  const seal = (sourceId: string, ref: string) => sealKnowledgeHandle({ s: sourceId, dv: 1, c: COMPARTMENT, r: ref, f: normalizeKnowledgeFilter(['docs']) });

  it('a raw ref is 422 RAW_REF_REFUSED', async () => {
    const ref = newRef();
    await commitNote(OWNER.accountId, SOURCE, ref);
    const raw = await fileSession(OWNER, SOURCE, { ref });
    expect([raw.status, raw.json.code]).toEqual([422, 'RAW_REF_REFUSED']);
  });

  it('a handle of another source is refused', async () => {
    const ref = newRef();
    await commitNote(OWNER.accountId, SOURCE, ref);
    await commitNote(OWNER.accountId, SOURCE_TWO, ref);
    const foreign = await fileSession(OWNER, SOURCE, { handle: seal(SOURCE_TWO, ref) });
    expect([foreign.status, foreign.json.code]).toEqual([422, 'NOTE_HANDLE_SOURCE_MISMATCH']);
  });

  it('a handle is unsealed only to compute the sha: the stored row never holds the handle or the raw ref', async () => {
    const ref = newRef();
    await commitNote(OWNER.accountId, SOURCE, ref);
    const handle = seal(SOURCE, ref);
    const id = await filed(await fileSession(OWNER, SOURCE, { handle }));
    const row = await approvalRow(id);
    const stored = JSON.stringify(row);
    expect(parseJson(row.change_spec).requested).toEqual({ erase: true, refSha256: sha256(ref) });
    expect(stored).not.toContain(handle);
    expect(stored).not.toContain(ref);
    const events = JSON.stringify((await pool.query('SELECT metadata FROM approval_events WHERE approval_id = $1', [id])).rows);
    const audits = JSON.stringify((await pool.query(`SELECT metadata FROM audit_events WHERE resource_id = $1 OR metadata->>'approvalId' = $1`, [id])).rows);
    for (const text of [events, audits]) { expect(text).not.toContain(handle); expect(text).not.toContain(ref); }
  });

  it('a source that declares no native note erasure is refused unsupported_on_target', async () => {
    const sha = await commitNote(OWNER.accountId, UNSUPPORTED, newRef());
    const answer = await fileSession(OWNER, UNSUPPORTED, { refSha256: sha });
    expect([answer.status, answer.json.code]).toEqual([422, 'unsupported_on_target']);
  });

  it("the administrator filer's status read carries no ownerAccountId, compartment or firstCommitAt (REST and MCP)", async () => {
    const sha = await commitNote(OWNER.accountId, SOURCE, newRef());
    const id = await filed(await fileBearer(ADMIN_CONN_REACH, SOURCE, { refSha256: sha }));
    const rest = await call(ADMIN_CONN_REACH, 'GET', `/delegation/access-requests/${id}`);
    expect(rest.status).toBe(200);
    for (const withheld of ['ownerAccountId', 'compartment', 'firstCommitAt']) expect(rest.text).not.toContain(withheld);
    expect(rest.text).not.toContain(OWNER.accountId);
    const viaMcp = await mcp(ADMIN_CONN_REACH, 'relayhall_access_request', { action: 'status', approvalId: id });
    expect(viaMcp.isError).toBe(false);
    for (const withheld of ['ownerAccountId', 'firstCommitAt']) expect(viaMcp.text).not.toContain(withheld);
    expect(viaMcp.text).not.toContain(OWNER.accountId);
  });
});

describeLive('test 3: who decides (only the owner Account, on its own stored session, with step-up)', () => {
  /** A fresh request an administrator filed for one of the owner's notes: no self-decision case for the owner. */
  const adminFiled = async (owner: Caller = OWNER): Promise<string> =>
    filed(await fileSession(ADMIN, SOURCE, { refSha256: await commitNote(owner.accountId, SOURCE, newRef()) }));
  const refusedPending = async (who: Caller, id: string, status: number, code: string, withStepUp = true): Promise<void> => {
    const answer = await decide(who, id, 'approve', withStepUp);
    expect({ who: who.label, status: answer.status, code: answer.json?.code }).toEqual({ who: who.label, status, code });
    expect((await approvalRow(id)).status).toBe('pending');
  };

  it('root is refused', async () => {
    await refusedPending(ROOT, await adminFiled(), 403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR');
  });

  it('the administrator who filed is refused', async () => {
    await refusedPending(ADMIN, await adminFiled(), 403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR');
  });

  it('another administrator is refused', async () => {
    await refusedPending(ADMIN_TWO, await adminFiled(), 403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR');
  });

  it("the owner's Connector and Agent are refused on the bearer (the session-only surface)", async () => {
    const id = await adminFiled();
    for (const who of [OWNER_CONN, OWNER_AGENT]) {
      const answer = await call(who, 'POST', `/approvals/${id}/approve`, {});
      expect({ who: who.label, status: answer.status, code: answer.json?.code }).toEqual({ who: who.label, status: 403, code: 'SESSION_ONLY' });
    }
    expect((await approvalRow(id)).status).toBe('pending');
  });

  it('the owner on a dashboard token (no stored login session) is refused DECIDER_SESSION_KIND', async () => {
    await refusedPending(onDashboardJwt(OWNER, await handleOf(OWNER.principalId)), await adminFiled(), 403, 'DECIDER_SESSION_KIND');
  });

  it('the owner without a step-up is refused STEP_UP_REQUIRED', async () => {
    await refusedPending(OWNER, await adminFiled(), 403, 'STEP_UP_REQUIRED', false);
  });

  it('an owner session lacking knowledge-contents:write is refused DECIDER_CEILING_EXCEEDED', async () => {
    const id = await adminFiled(VIEWER_OWNER);
    const answer = await decide(VIEWER_OWNER, id);
    expect([answer.status, answer.json?.code, answer.json?.scope]).toEqual([403, 'DECIDER_CEILING_EXCEEDED', 'knowledge-contents:write']);
    expect((await approvalRow(id)).status).toBe('pending');
  });

  it('the owner on its stored session with step-up decides (the positive case)', async () => {
    const id = await filed(await fileBearer(OWNER_CONN, SOURCE, { refSha256: await commitNote(OWNER.accountId, SOURCE, newRef()) }));
    const answer = await decide(OWNER, id);
    expect([answer.status, answer.json?.approval?.status]).toEqual([200, 'approved']);
  });
});

describeLive("test 7: self-decision (the owner decides its own request; the lift is this target's alone)", () => {
  it('the owner files and decides its own request (filedBy owner)', async () => {
    const id = await filed(await fileSession(OWNER, SOURCE, { refSha256: await commitNote(OWNER.accountId, SOURCE, newRef()) }));
    const answer = await decide(OWNER, id);
    expect({ status: answer.status, code: answer.json?.code ?? null }).toEqual({ status: 200, code: null });
    expect((await orderAudit(id))[0]?.filedBy).toBe('owner');
  });

  it("the owner's Connector files and the owner decides (filedBy owner_connector)", async () => {
    const id = await filed(await fileBearer(OWNER_CONN, SOURCE, { refSha256: await commitNote(OWNER.accountId, SOURCE, newRef()) }));
    const answer = await decide(OWNER, id);
    expect({ status: answer.status, code: answer.json?.code ?? null }).toEqual({ status: 200, code: null });
    expect((await orderAudit(id))[0]?.filedBy).toBe('owner_connector');
  });

  it('an administrator files and the owner decides (no self case, filedBy administrator)', async () => {
    const id = await filed(await fileSession(ADMIN, SOURCE, { refSha256: await commitNote(OWNER.accountId, SOURCE, newRef()) }));
    const answer = await decide(OWNER, id);
    expect({ status: answer.status, code: answer.json?.code ?? null }).toEqual({ status: 200, code: null });
    expect((await orderAudit(id))[0]?.filedBy).toBe('administrator');
  });
});

describeLive('tests 4, 5, 8, 11 and 14: the order, the receipt, and what never leaks', () => {
  let id: string; let ref: string; let signed: string; let order: any;
  const dialSpy = () => jest.spyOn(dialClient, 'dialKnowledgeSource');

  it('test 11: with the keyset unset the decide is refused and writes nothing', async () => {
    ref = newRef();
    id = await filed(await fileBearer(ADMIN_CONN_REACH, SOURCE, { refSha256: await commitNote(OWNER.accountId, SOURCE, ref) }));
    const jtiBefore = Number((await pool.query('SELECT COUNT(*)::int AS n FROM knowledge_assertion_jti WHERE source_id = $1', [SOURCE])).rows[0].n);
    delete process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS;
    resetKnowledgeAssertionKeysetCache();
    try {
      const answer = await decide(OWNER, id);
      expect([answer.status, answer.json?.code]).toEqual([503, 'KNOWLEDGE_ASSERTION_KEYSET_MISSING']);
    } finally {
      process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = ASSERTION_KEYS;
      resetKnowledgeAssertionKeysetCache();
    }
    const row = await approvalRow(id);
    expect([row.status, row.applied_effect]).toEqual(['pending', null]);
    expect(await orderAudit(id)).toEqual([]);
    expect(Number((await pool.query('SELECT COUNT(*)::int AS n FROM knowledge_assertion_jti WHERE source_id = $1', [SOURCE])).rows[0].n)).toBe(jtiBefore);
  });

  it('test 4 + 11: the decide signs one order, dials nothing and calls no write door; the order verifies against the published keyset', async () => {
    const dial = dialSpy();
    const writes = jest.spyOn(writeExecutor, 'executeKnowledgeWrite');
    try {
      const answer = await decide(OWNER, id);
      expect([answer.status, answer.json?.approval?.status]).toEqual([200, 'approved']);
      expect(dial).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
    } finally {
      dial.mockRestore();
      writes.mockRestore();
    }
    const row = await approvalRow(id);
    order = parseJson(row.applied_effect).order;
    signed = order.signedOrder;
    expect(Object.keys(order).sort()).toEqual(['exp', 'iat', 'jti', 'kid', 'refSha256', 'requestId', 'signedOrder', 'sourceId']);
    const [h, c, s] = signed.split('.');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString());
    const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
    expect(header).toEqual({ alg: 'EdDSA', typ: ERASURE_ORDER_TYP, kid: 'ne-live' });
    expect(Object.keys(claims)).toEqual(['iss', 'act', 'aud', 'rid', 'src', 'rsh', 'iat', 'nbf', 'exp', 'jti']);
    expect(claims).toMatchObject({ act: 'relayhall-core', aud: SOURCE, src: SOURCE, rid: id, rsh: sha256(ref), jti: order.jti, exp: order.exp });
    expect(claims.exp - claims.iat).toBe(604_800);
    expect(claims.iss).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api$/);
    const jwk = knowledgeAssertionJwks().keys.find((k: any) => k.kid === header.kid);
    expect(crypto.verify(null, Buffer.from(`${h}.${c}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'))).toBe(true);
    const jti = (await pool.query('SELECT expires_at, source_id FROM knowledge_assertion_jti WHERE jti = $1', [order.jti])).rows[0];
    expect([new Date(jti.expires_at).getTime() / 1000, String(jti.source_id)]).toEqual([order.exp, SOURCE]);
    expect(parseJson(row.change_spec).approved).toEqual({ erase: true, refSha256: sha256(ref) });
  });

  it('test 5: the signed order is in no requester read, no event and no audit row; only the session point read returns it', async () => {
    expect({ ordered: typeof signed }).toEqual({ ordered: 'string' });
    const rest = await call(ADMIN_CONN_REACH, 'GET', `/delegation/access-requests/${id}`);
    expect(rest.status).toBe(200);
    expect(rest.text).not.toContain(signed);
    // The requester reads the order's ids (its nonce among them), never the token.
    expect(rest.text).toContain(order.jti);
    const viaMcp = await mcp(ADMIN_CONN_REACH, 'relayhall_access_request', { action: 'status', approvalId: id });
    expect(viaMcp.isError).toBe(false);
    expect(viaMcp.text).not.toContain(signed);
    // ...and on the owner's own Connector, for a request it filed and its owner decided.
    const own = await filed(await fileBearer(OWNER_CONN, SOURCE, { refSha256: await commitNote(OWNER.accountId, SOURCE, newRef()) }));
    expect((await decide(OWNER, own)).status).toBe(200);
    const ownToken = parseJson((await approvalRow(own)).applied_effect).order.signedOrder;
    expect(typeof ownToken).toBe('string');
    const ownRest = await call(OWNER_CONN, 'GET', `/delegation/access-requests/${own}`);
    const ownMcp = await mcp(OWNER_CONN, 'relayhall_access_request', { action: 'status', approvalId: own });
    expect([ownRest.status, ownMcp.isError]).toEqual([200, false]);
    expect(ownRest.text).not.toContain(ownToken);
    expect(ownMcp.text).not.toContain(ownToken);
    const events = (await pool.query('SELECT action, metadata FROM approval_events WHERE approval_id = $1', [id])).rows;
    expect(events.map((e: any) => e.action)).toEqual(expect.arrayContaining(['approval.requested', 'approval.approved']));
    expect(JSON.stringify(events)).not.toContain(signed);
    const audits = (await pool.query(`SELECT action, metadata FROM audit_events WHERE resource_id = $1 OR metadata->>'approvalId' = $1`, [id])).rows;
    expect(audits.map((a: any) => a.action)).toEqual(expect.arrayContaining(['approval.approve', 'knowledge.note.erasure.order']));
    expect(JSON.stringify(audits)).not.toContain(signed);
    const point = await call(OWNER, 'GET', `/approvals/${id}`);
    expect(point.status).toBe(200);
    expect(point.json.approval.change.appliedEffect.order.signedOrder).toBe(signed);
    // B2: the request page's holder flag is the receipt route's own rule (the owner, root, an administrator).
    expect(point.json.decision.noteErase.mayHandleOrder).toBe(true);
    for (const who of [ROOT, ADMIN_TWO]) {
      const read = await call(who, 'GET', `/approvals/${id}`);
      expect({ who: who.label, holder: read.json?.decision?.noteErase?.mayHandleOrder, order: read.json?.approval?.change?.appliedEffect?.order?.signedOrder })
        .toEqual({ who: who.label, holder: true, order: signed });
    }
    // The owner who filed its own request and decided it reads its order on the session point read.
    const ownPoint = await call(OWNER, 'GET', `/approvals/${own}`);
    expect([ownPoint.json.approval.change.appliedEffect.order.signedOrder, ownPoint.json.decision.noteErase.mayHandleOrder]).toEqual([ownToken, true]);
    // Anyone else reads nothing (concealed as an absent id).
    const outsider = await call(OTHER, 'GET', `/approvals/${id}`);
    expect([outsider.status, outsider.text.includes(signed)]).toEqual([404, false]);
  });

  it('test 14: the residual line is on the request page before the run, and the order state is ordered', async () => {
    expect({ ordered: typeof signed }).toEqual({ ordered: 'string' });
    const point = await call(OWNER, 'GET', `/approvals/${id}`);
    expect(point.json.decision.noteErase.orderState).toBe('ordered');
    expect(point.json.decision.noteErase.residuals.map((r: any) => r.key)).toContain(GOVERNOR_PROPOSAL_TITLES_RESIDUAL);
  });

  const envelopeFor = (over: Record<string, unknown> = {}) => {
    const receipt = {
      version: 1, deployment: 'ne-deployment', request: id, ref, tombstone_version: 3, opened_at: '2026-11-09T10:00:00+00:00',
      opened_by: 'operator', closed_at: '2026-11-09T10:05:00.123456+00:00', erased: { lexical: 2, cas: 1 },
      retained_shared: { cas: 0, objects: 1 }, commitments: [DIGEST_SENTINEL], wal: { archive_deadline: '2026-11-16T10:05:00+00:00' },
      backups: { retention_days: 30, deadline: '2026-12-09T10:05:00+00:00' }, residuals: ['WAL résidu'],
      ...((over.receipt as object) ?? {}),
    };
    const receiptSha = sha256(pythonCanonicalJson(receipt));
    return {
      ok: true, receipt_id: receiptIdOf('ne-deployment', id, receiptSha), receipt_sha256: receiptSha, request_id: id, source: SOURCE,
      ref_sha256: sha256(ref), receipt, order_kid: order.kid, order_jti: order.jti, additional_residuals: [GOVERNOR_PROPOSAL_TITLES_RESIDUAL],
      ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'receipt')),
    };
  };
  const post = async (who: Caller, body: Record<string, unknown>, stepUp = true, headers: Record<string, string> = {}) => call(who, 'POST',
    `/approvals/${id}/erasure-receipt`, { ...(stepUp ? { stepUpToken: (await stepUpService.mint(who.principalId, 'knowledge.note.erasure.receipt', id, 'password')).token } : {}), ...body }, headers);

  it('test 8: who may record, the step-up, and each mismatch refused', async () => {
    expect({ ordered: typeof signed }).toEqual({ ordered: 'string' });
    const other = await post(OTHER, { envelope: envelopeFor() });
    expect([other.status, other.json?.code]).toEqual([404, 'APPROVAL_NOT_FOUND']);
    const bearer = await call(OWNER_CONN, 'POST', `/approvals/${id}/erasure-receipt`, { envelope: envelopeFor() });
    expect([bearer.status, bearer.json?.code]).toEqual([403, 'SESSION_ONLY']);
    const noStepUp = await post(OWNER, { envelope: envelopeFor() }, false);
    expect([noStepUp.status, noStepUp.json?.code]).toEqual([403, 'STEP_UP_REQUIRED']);
    for (const [over, code] of [
      [{ request_id: crypto.randomUUID() }, 'RECEIPT_REQUEST_MISMATCH'], [{ source: SOURCE_TWO }, 'RECEIPT_SOURCE_MISMATCH'],
      [{ ref_sha256: sha256('another') }, 'RECEIPT_REF_MISMATCH'], [{ receipt_sha256: sha256('x') }, 'RECEIPT_SHA256_MISMATCH'],
      [{ order_jti: 'another-jti-0123456789' }, 'RECEIPT_ORDER_JTI_MISMATCH'], [{ order_kid: 'another' }, 'RECEIPT_ORDER_KID_MISMATCH'],
      [{ additional_residuals: [] }, 'RECEIPT_RESIDUAL_MISSING'],
    ] as Array<[Record<string, unknown>, string]>) {
      const answer = await post(OWNER, { envelope: envelopeFor(over) });
      expect({ over: Object.keys(over), status: answer.status, code: answer.json?.code }).toEqual({ over: Object.keys(over), status: 422, code });
    }
    const freeText = await post(ROOT, { refusal: { request_id: id, refused: 'the operator disagreed' } });
    expect([freeText.status, freeText.json?.code]).toEqual([422, 'RECEIPT_REFUSAL_CODE']);
    const refusal = await post(ADMIN, { refusal: { request_id: id, refused: 'order signature' } });
    expect([refusal.status, refusal.json?.orderState]).toEqual([200, 'refused']);
    // B1: the executor's run-level literal is recordable byte for byte; the old shortened text is not.
    const shortened = await post(ADMIN, { refusal: { request_id: id, refused: 'erasure needs a tombstoned head' } });
    expect([shortened.status, shortened.json?.code]).toEqual([422, 'RECEIPT_REFUSAL_CODE']);
    const runLevel = await post(OWNER, { refusal: { request_id: id, refused: 'erasure needs a tombstoned head: retire the live note first' } });
    expect([runLevel.status, runLevel.json?.orderState]).toEqual([200, 'refused']);
    const shown = (await call(OWNER, 'GET', `/approvals/${id}`)).json.decision.noteErase;
    expect([shown.orderState, shown.refusalCode]).toEqual(['refused', 'erasure needs a tombstoned head: retire the live note first']);
    expect(parseJson((await approvalRow(id)).applied_effect).orderRefusals.map((r: any) => r.code))
      .toEqual(['order signature', 'erasure needs a tombstoned head: retire the live note first']);
    expect(parseJson((await approvalRow(id)).applied_effect).receipt).toBeUndefined();
  });

  it('test 8 + 14: a good envelope (non-ASCII inside) stores only the kept fields, the residual constant, and no body is kept anywhere', async () => {
    expect({ ordered: typeof signed }).toEqual({ ordered: 'string' });
    const answer = await post(OWNER, { envelope: envelopeFor() }, true, { 'Idempotency-Key': `ne-receipt-${tag()}` });
    expect([answer.status, answer.json?.orderState]).toEqual([200, 'erased']);
    const effect = parseJson((await approvalRow(id)).applied_effect);
    expect(Object.keys(effect.receipt).sort()).toEqual([
      'additionalResiduals', 'backupDeadline', 'closedAt', 'receiptId', 'receiptSha256', 'recordedAt', 'retainedShared', 'walArchiveDeadline']);
    expect(effect.receipt).toMatchObject({ additionalResiduals: [GOVERNOR_PROPOSAL_TITLES_RESIDUAL], retainedShared: true,
      backupDeadline: '2026-12-09T10:05:00+00:00', walArchiveDeadline: '2026-11-16T10:05:00+00:00', closedAt: '2026-11-09T10:05:00.123456+00:00' });
    const point = await call(OWNER, 'GET', `/approvals/${id}`);
    expect(point.json.decision.noteErase.orderState).toBe('erased');
    expect(point.json.decision.noteErase.residuals.map((r: any) => r.key)).toContain(GOVERNOR_PROPOSAL_TITLES_RESIDUAL);
    const again = await post(OWNER, { envelope: envelopeFor() });
    expect([again.status, again.json?.code]).toEqual([409, 'NOTE_ERASE_RECEIPT_RECORDED']);
    // No request-body log or idempotency record keeps the envelope.
    const kept = JSON.stringify((await pool.query('SELECT * FROM operation_idempotency_records')).rows);
    expect(kept).not.toContain(DIGEST_SENTINEL);
    expect(kept).not.toContain(ref);
  });

  it("test 5: the receipt's retainedShared is in no requester read (REST and MCP status, /approvals, the hub) for an administrator Connector or the owner's Connector; the decider reads it", async () => {
    expect({ ordered: typeof signed }).toEqual({ ordered: 'string' });
    // The owner's Connector files a second request; the owner decides it and records its receipt (bytes retained as shared).
    const ownRef = newRef();
    const own = await filed(await fileBearer(OWNER_CONN, SOURCE, { refSha256: await commitNote(OWNER.accountId, SOURCE, ownRef) }));
    expect((await decide(OWNER, own)).status).toBe(200);
    const ownOrder = parseJson((await approvalRow(own)).applied_effect).order;
    const ownReceipt = { version: 1, deployment: 'ne-deployment', request: own, ref: ownRef, closed_at: '2026-11-09T11:00:00+00:00', retained_shared: { objects: 2 } };
    const ownSha = sha256(pythonCanonicalJson(ownReceipt));
    const recorded = await call(OWNER, 'POST', `/approvals/${own}/erasure-receipt`, {
      stepUpToken: (await stepUpService.mint(OWNER.principalId, 'knowledge.note.erasure.receipt', own, 'password')).token,
      envelope: {
        ok: true, receipt_id: receiptIdOf('ne-deployment', own, ownSha), receipt_sha256: ownSha, request_id: own, source: SOURCE,
        ref_sha256: sha256(ownRef), receipt: ownReceipt, order_kid: ownOrder.kid, order_jti: ownOrder.jti, additional_residuals: [GOVERNOR_PROPOSAL_TITLES_RESIDUAL],
      },
    });
    expect([recorded.status, recorded.json?.orderState]).toEqual([200, 'erased']);
    const keysOf = (value: unknown): string[] => (value && typeof value === 'object'
      ? Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) => [key, ...keysOf(inner)]) : []);
    for (const [requester, approvalId] of [[ADMIN_CONN_REACH, id], [OWNER_CONN, own]] as Array<[Caller, string]>) {
      // Stored: the flag is kept on the row.
      const stored = parseJson((await approvalRow(approvalId)).applied_effect).receipt;
      expect({ requester: requester.label, retainedShared: stored.retainedShared }).toEqual({ requester: requester.label, retainedShared: true });
      // The requester's REST status read carries the receipt, never the flag.
      const rest = await call(requester, 'GET', `/delegation/access-requests/${approvalId}`);
      expect({ requester: requester.label, status: rest.status, receipt: rest.text.includes(String(stored.receiptId)) })
        .toEqual({ requester: requester.label, status: 200, receipt: true });
      expect({ requester: requester.label, plane: 'rest', flag: keysOf(rest.json).includes('retainedShared') })
        .toEqual({ requester: requester.label, plane: 'rest', flag: false });
      const viaMcp = await mcp(requester, 'relayhall_access_request', { action: 'status', approvalId });
      expect({ requester: requester.label, isError: viaMcp.isError, receipt: viaMcp.text.includes(String(stored.receiptId)) })
        .toEqual({ requester: requester.label, isError: false, receipt: true });
      expect({ requester: requester.label, plane: 'mcp', flag: viaMcp.text.includes('retainedShared') })
        .toEqual({ requester: requester.label, plane: 'mcp', flag: false });
      // The deciding owner's session point read keeps it.
      const decider = await call(OWNER, 'GET', `/approvals/${approvalId}`);
      expect({ requester: requester.label, view: decider.json?.decision?.view, flag: decider.json?.approval?.change?.appliedEffect?.receipt?.retainedShared })
        .toEqual({ requester: requester.label, view: 'decider', flag: true });
    }
    // The administrator Account whose Connector filed, on a login that is not a stored session (so no self-decision
    // lift), reads /approvals as the requester: the point read and the hub.
    const adminRequester = onDashboardJwt(ADMIN, await handleOf(ADMIN.principalId));
    const point = await call(adminRequester, 'GET', `/approvals/${id}`);
    expect({ status: point.status, view: point.json?.decision?.view, receipt: Boolean(point.json?.approval?.change?.appliedEffect?.receipt?.receiptId) })
      .toEqual({ status: 200, view: 'requester', receipt: true });
    expect({ plane: 'approvals', flag: keysOf(point.json).includes('retainedShared') }).toEqual({ plane: 'approvals', flag: false });
    const hub = await call(adminRequester, 'GET', '/approvals?view=hub&status=decided');
    const item = (hub.json?.approvals ?? []).find((entry: any) => entry?.id === id);
    expect({ status: hub.status, view: item?.view, receipt: Boolean(item?.change?.appliedEffect?.receipt?.receiptId) })
      .toEqual({ status: 200, view: 'requester', receipt: true });
    expect({ plane: 'hub', flag: keysOf(item).includes('retainedShared') }).toEqual({ plane: 'hub', flag: false });
  });

  it('test 5: no audit row, event, change_spec, applied_effect or order claim holds the reason, a raw ref, a handle or the digest list', async () => {
    expect({ ordered: typeof signed }).toEqual({ ordered: 'string' });
    const approvals = JSON.stringify((await pool.query(
      `SELECT change_spec, applied_effect, session_evidence FROM approvals WHERE target_type = $1`, [NOTE_ERASE_TARGET])).rows);
    const events = JSON.stringify((await pool.query(
      `SELECT e.metadata FROM approval_events e JOIN approvals a ON a.id = e.approval_id WHERE a.target_type = $1`, [NOTE_ERASE_TARGET])).rows);
    const audits = JSON.stringify((await pool.query(
      `SELECT metadata FROM audit_events WHERE action LIKE 'knowledge.note.erasure.%' OR action LIKE 'approval.%'`)).rows);
    const claims = Buffer.from(signed.split('.')[1], 'base64url').toString();
    for (const [where, text] of [['approvals', approvals], ['events', events], ['audits', audits], ['claims', claims]]) {
      for (const sentinel of [REASON_SENTINEL, ref, DIGEST_SENTINEL]) {
        expect({ where, holds: text.includes(sentinel) }).toEqual({ where, holds: false });
      }
    }
    // The reason lives in its own column only.
    expect(String((await approvalRow(id)).reason)).toContain(REASON_SENTINEL);
  });
});

describeLive('test 9: one open request per note', () => {
  it('a second filing is refused while one is pending and while its order is unexpired and unrun; accepted once the order lapsed', async () => {
    const sha = await commitNote(OWNER.accountId, SOURCE, newRef());
    const first = await filed(await fileSession(ADMIN, SOURCE, { refSha256: sha }));
    const pending = await fileBearer(OWNER_CONN, SOURCE, { refSha256: sha });
    expect([pending.status, pending.json?.code]).toEqual([409, 'NOTE_ERASE_PENDING']);
    expect((await decide(OWNER, first)).status).toBe(200);
    const approved = await fileSession(OWNER, SOURCE, { refSha256: sha });
    expect([approved.status, approved.json?.code]).toEqual([409, 'NOTE_ERASE_PENDING']);
    const order = parseJson((await approvalRow(first)).applied_effect).order;
    const view = (await call(OWNER, 'GET', `/approvals/${first}`)).json.decision.noteErase;
    expect([view.orderState, view.orderExpiresAt]).toEqual(['ordered', new Date(order.exp * 1000).toISOString()]);
    await pool.query(`UPDATE approvals SET applied_effect = jsonb_set(applied_effect, '{order,exp}', to_jsonb(EXTRACT(EPOCH FROM NOW())::bigint - 1)) WHERE id = $1`, [first]);
    const point = await call(OWNER, 'GET', `/approvals/${first}`);
    expect(point.json.decision.noteErase.orderState).toBe('lapsed');
    await filed(await fileSession(OWNER, SOURCE, { refSha256: sha }));
  });

  it('two concurrent filings by two filers on one note: exactly one is filed (the in-transaction lock), in every round', async () => {
    for (let round = 0; round < 4; round += 1) {
      const sha = await commitNote(OWNER.accountId, SOURCE, newRef());
      const answers = await Promise.all([fileSession(OWNER, SOURCE, { refSha256: sha }), fileSession(ADMIN, SOURCE, { refSha256: sha }),
        fileSession(ROOT, SOURCE, { refSha256: sha })]);
      const outcome = answers.map((answer) => (answer.status === 202 ? 'filed' : `${answer.status} ${answer.json?.code}`)).sort();
      expect({ round, outcome }).toEqual({ round, outcome: ['409 NOTE_ERASE_PENDING', '409 NOTE_ERASE_PENDING', 'filed'] });
      const open = (await pool.query(`SELECT count(*)::int AS n FROM approvals WHERE target_type = $1 AND change_spec->'requested'->>'refSha256' = $2`,
        [NOTE_ERASE_TARGET, sha])).rows[0].n;
      expect({ round, open }).toEqual({ round, open: 1 });
    }
  });
});

describeLive('test 10: the owner is told when an administrator files', () => {
  it('a Decision item waits on the owner, content-free on a bearer; nobody else sees it; the Timeline shows the filing', async () => {
    const sha = await commitNote(OWNER.accountId, SOURCE_TWO, newRef());
    // ADMIN's login session reaches every source (no delegation chain).
    const id = await filed(await fileSession(ADMIN, SOURCE_TWO, { refSha256: sha }));
    const own = await call(OWNER, 'GET', '/notifications/actions');
    expect(own.status).toBe(200);
    const items = own.json.items.filter((item: any) => item.kind === 'decision' && item.object?.id === id);
    expect(items).toHaveLength(1);
    const ownerQueue = await call(OWNER_CONN, 'GET', '/notifications/actions/owner');
    const queued = ownerQueue.json.items.filter((item: any) => item.object?.id === id);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ kind: 'decision', readable: false, object: { title: null } });
    // The tool pages its list (20 a page): read on until the item is found, as an agent would.
    let viaMcp = await mcp(OWNER_CONN, 'relayhall_action_items_list', {});
    for (let offset = 20; !viaMcp.text.includes(id) && viaMcp.text.includes('call again with offset=') && offset <= 400; offset += 20) {
      viaMcp = await mcp(OWNER_CONN, 'relayhall_action_items_list', { offset });
    }
    expect(viaMcp.isError).toBe(false);
    expect(viaMcp.text).toContain(id);
    const outsider = await call(OTHER, 'GET', '/notifications/actions');
    expect(JSON.stringify(outsider.json.items)).not.toContain(id);
    for (const text of [JSON.stringify(items), JSON.stringify(queued), viaMcp.text]) {
      expect(text).not.toContain(REASON_SENTINEL);
      expect(text).not.toContain('note/');
    }
    const timeline = await call(OWNER, 'GET', '/notifications/timeline');
    expect(timeline.status).toBe(200);
    expect(JSON.stringify(timeline.json.items)).toContain(id);
  });
});

/**
 * DD-7 review N2: a DOCUMENT committed through the write door (its intent row
 * carries a document proposal marker, KnowledgeWriteAuditService) under the
 * same outcome row shape a note has.
 */
async function commitDocument(accountId: string, sourceId: string, ref: string): Promise<string> {
  const auditRef = `ka_${crypto.randomBytes(16).toString('hex')}`;
  await pool.query(
    `INSERT INTO knowledge_write_audit (audit_ref, phase, op, outcome, acting_principal_id, account_principal_id, source_id, ref_sha256)
     VALUES ($1, 'intent', 'commit', 'dialing', $2, $2, $3, $4)`,
    [auditRef, accountId, sourceId, DOCUMENT_PROPOSAL_CREATE_MARKER]);
  await pool.query(
    `INSERT INTO knowledge_write_audit (audit_ref, phase, op, outcome, acting_principal_id, account_principal_id, source_id, compartment, ref_sha256, content_sha256)
     VALUES ($1, 'outcome', 'commit', 'committed', $2, $2, $3, $4, $5, $6)`,
    [auditRef, accountId, sourceId, COMPARTMENT, sha256(ref), sha256(`${ref}:content`)]);
  return sha256(ref);
}

describeLive('the kinds never cross (DD-7 review N2): a note erase never reaches a document', () => {
  it("the owner's DOCUMENT commit is 404 as a note, byte-identical to an absent ref (the note owner proof reads note commits only)", async () => {
    const absent = await fileSession(OWNER, SOURCE, { refSha256: sha256(`absent-${tag()}`) });
    const docSha = await commitDocument(OWNER.accountId, SOURCE, `doc/${crypto.randomBytes(16).toString('hex')}`);
    const asNote = await fileSession(OWNER, SOURCE, { refSha256: docSha });
    expect([asNote.status, asNote.json?.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    expect(asNote.text).toBe(absent.text);
  });

  it('a handle of a document or of its derived text is refused NOTE_HANDLE_IS_DOCUMENT; a note handle of the same owner files', async () => {
    const docRef = `doc/${crypto.randomBytes(16).toString('hex')}`;
    await commitDocument(OWNER.accountId, SOURCE, docRef);
    const seal = (ref: string) => sealKnowledgeHandle({ s: SOURCE, dv: 1, c: COMPARTMENT, r: ref, f: normalizeKnowledgeFilter(['docs']) });
    for (const ref of [docRef, `${docRef}.text`]) {
      const answer = await fileSession(OWNER, SOURCE, { handle: seal(ref) });
      expect({ ref: ref.endsWith('.text') ? 'derived' : 'original', status: answer.status, code: answer.json?.code })
        .toEqual({ ref: ref.endsWith('.text') ? 'derived' : 'original', status: 422, code: 'NOTE_HANDLE_IS_DOCUMENT' });
    }
    const noteRef = newRef();
    await commitNote(OWNER.accountId, SOURCE, noteRef);
    await filed(await fileSession(OWNER, SOURCE, { handle: seal(noteRef) }));
  });
});
