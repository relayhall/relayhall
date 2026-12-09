/**
 * Repository map, slice RM-1 (repository map design, ratified by owner ruling
 * E538, sections 3.1-3.5, 4.3 and 9.1-9.2), over a REAL PostgreSQL and the
 * PRODUCTION routers:
 *
 *   (D) declarations: forge hosts and credential references are declared and
 *       changed by an administrator login session with a step-up only; a
 *       ceiling widening is its own audited event.
 *   (R) the record: register on a declared host with a usable credential;
 *       every refusal by name with nothing written; the registrant is the
 *       Account.
 *   (C) concealment: a record the caller cannot read answers exactly as an
 *       unknown id; lists hold only readable records; readers come from
 *       attachments and leave with a detach.
 *   (A) attach: two authorities and the ceiling; a direct attach needs both on
 *       a login session with a step-up; the change request is decided by the
 *       holder of the missing authority, never by its own filer; the ceiling
 *       and the lock are re-checked at decide.
 *   (I) immutability: url, branch and credentialRef once attached or
 *       requested, in the service and in the store.
 *   (U) unregister and erase: the direct act and the two change kinds.
 *   (X) the exporter's repository section over stored rows: per-record
 *       isolation (a malformed record is omitted, the snapshot still valid),
 *       filtered grantees, export status and its audit row.
 *   (M) migration 178: replays over every row it admitted; the target
 *       vocabulary; the upgrade from 176's vocabulary.
 *
 * DESTRUCTIVE: writes principals, groups, projects, services, repositories,
 * approvals, step-up tokens and audit rows. It refuses any deployment database
 * and any non-local host, and FAILS — never skips — without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { replayInRolledBackTransaction, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the repository map core is measured on stored rows, so this suite never skips. '
    + 'Load database/init.sql into a disposable database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The repository map suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 37).toString('base64') });
process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper';
// RM-4 (Q4=A): an approved repository erase signs its order, as note and document erase do; U3 measures it.
const ASSERTION_KEYS = JSON.stringify({
  'rm-live': (crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64'),
});
process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = ASSERTION_KEYS;
process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'rm-live';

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
const { CHANGE_TARGET_TYPES } = require('../utils/changeTargets');
const { resetKnowledgeAssertionKeysetCache } = require('../services/KnowledgeAssertionSigner');
const { insertGroupRow } = require('./support/groupRows');
const {
  validateLifecycleConfig, prepareLifecycleGeneration, commitLifecycleGeneration, parseLifecycleJson,
} = require('../services/KnowledgeLifecycleExporter');
const { validateRepositoryElement, readRepositoryExportRows } = require('../services/KnowledgeRepositoryExport');
// CodeMap v2 RM-1b (the (CM) block).
const {
  knowledgeRepositoryService, REBUILD_DAILY_LIMIT, accountHoldsTargetAuthority,
  accountHoldsRecordAuthority, accountHoldsDetachRecordAuthority,
} = require('../services/KnowledgeRepositoryService');
const { runInCliHandoff } = require('../utils/cliHandoffContext');
const { scopesForRole } = require('../utils/identityScopes');

jest.setTimeout(300_000);

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const FILE_176 = path.join(MIGRATIONS, '176_knowledge_source_change_targets.sql');
const FILE_178 = path.join(MIGRATIONS, '178_knowledge_repositories.sql');
// KA-3 (E612): migration 179 restates approvals_target_type_check after 178 by
// name, 178's list with knowledge.source_configuration appended. The live
// vocabulary is 179's, and a replay of 178 sets aside the rows only 179 admits.
const FILE_179 = path.join(MIGRATIONS, '179_knowledge_source_configuration_target.sql');
const FILE_180 = path.join(MIGRATIONS, '180_main_s1_tranche1_targets.sql');
const FILE_182 = path.join(MIGRATIONS, '182_main_t2a_task_targets.sql');
const FILE_183 = path.join(MIGRATIONS, '183_main_t2b_registry_targets.sql');
const FILE_184 = path.join(MIGRATIONS, '184_main_t3a_identity_targets.sql');
const FILE_185 = path.join(MIGRATIONS, '185_main_t3b_config_targets.sql');
const FILE_186 = path.join(MIGRATIONS, '186_main_t3c_rest_targets.sql');
const FILE_187 = path.join(MIGRATIONS, '187_main_t3d_e716_targets.sql');
const FILE_189 = path.join(MIGRATIONS, '189_knowledge_note_erase_target.sql');
// DD-7 (card 7caff884): 190 restates 189's vocabulary plus knowledge.document_erase; it is now the newest.
const FILE_190 = path.join(MIGRATIONS, '190_knowledge_document_erase_target.sql');
const FILE_198 = path.join(MIGRATIONS, '198_connector_object_cap_target.sql');
const FILE_200 = path.join(MIGRATIONS, '200_gateway_change_targets.sql');
// CodeMap v2 RM-1b (E961(b)): 202 restates 200's vocabulary plus knowledge.repository_rebuild; it is now the newest.
const FILE_202 = path.join(MIGRATIONS, '215_f8_messaging_gateway_completion.sql');
// The store rules CM-S3/CM-S4 and the lock probes measure live in migration 202 itself (the owner-shape and
// immutability triggers); FILE_202 above names the newest vocabulary restatement, which redefines neither, so the
// store replay reads 202 by name (the knowledge-repository drill mutates this file).
const FILE_202_STORE = path.join(MIGRATIONS, '202_codemap_cq2_cq3_contract.sql');
const FILE_207 = path.join(MIGRATIONS, '207_tool_registry.sql');
const FILE_216 = path.join(MIGRATIONS, '216_rc_approvals_target_type_union.sql');
const FILE_219 = path.join(MIGRATIONS, '219_connector_selectability.sql');
const FILE_228 = path.join(MIGRATIONS, '228_execution_setting_change_requests.sql');
// F7-QUOTA S2 (card 5908f92c) - reserved slot 232 (230-231 held in RESERVED): principal.quota appended.
const FILE_232 = path.join(MIGRATIONS, '232_principal_quota_overrides.sql');
// Runner identity S1 (card 7ad3f3f0) - reserved slot 234 (233 held in RESERVED): connector.invoker_disclosure appended.
const FILE_234 = path.join(MIGRATIONS, '234_invoker_provenance_and_disclosure.sql');
const ATTACH = 'knowledge.repository_attach';
const UNREGISTER = 'knowledge.repository_unregister';
const ERASE = 'knowledge.repository_erase';
const DETACH = 'knowledge.repository_detach';
const REASON = 'Repository map drill: this map belongs with the team that maintains the code.';
const SYSTEM_ACTOR = { handle: 'rm1-suite', authMethod: 'system' as const };

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Caller { label: string; principalId: string; accountId: string; headers: Record<string, string> }
interface Answer { status: number; json: any; text: string; headers: Record<string, string> }

function normalizedHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lowerKey = key.toLowerCase();
    if (lowerKey === 'date') return;
    out[lowerKey] = value;
  });
  return out;
}

async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method, headers: { 'Content-Type': 'application/json', ...who.headers }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text, headers: normalizedHeaders(response.headers) };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');

async function makeAccount(role: string, label: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`rm1-${label}-${tag()}`, role])).rows[0].id);
}

async function person(label: string, role: string): Promise<Caller> {
  const accountId = await makeAccount(role, label);
  const minted = await loginSessionService.mint({ principalId: accountId });
  return { label, principalId: accountId, accountId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function credentialOf(label: string, accountId: string, principalId: string, scopes: string[]): Promise<Caller> {
  const issued = await principalService.issueCredential({ principalId, scopes, label: `rm1-${tag()}`, transport: 'any' }, SYSTEM_ACTOR);
  return { label, principalId, accountId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function connectorOf(label: string, accountId: string, scopes: string[]): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'repository map drill connector', $3::jsonb) RETURNING id`,
    [`rm1-${label}-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  return credentialOf(label, accountId, String(created.rows[0].id), scopes);
}

async function agentOf(label: string, accountId: string, scopes: string[]): Promise<Caller> {
  const parent = await connectorOf(`${label}-parent`, accountId, scopes);
  const task = await pool.query(`INSERT INTO tasks (title, status) VALUES ($1, 'todo') RETURNING id`, [`rm1-agent-task-${tag()}`]);
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`rm1-${label}-${tag()}`, parent.principalId, String(task.rows[0].id), JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  return credentialOf(label, accountId, String(created.rows[0].id), scopes);
}

async function stepUp(who: Caller, action: string, target: string): Promise<string> {
  return (await stepUpService.mint(who.principalId, action, target, 'password')).token;
}

type Filed = { ok: true; id: string } | { ok: false; status: number; code: string; body: any };
async function file(who: Caller, door: 'session' | 'bearer', body: Record<string, unknown>): Promise<Filed> {
  const answered = await call(who, 'POST', door === 'session' ? '/approvals/requests' : '/delegation/access-requests', { kind: 'change', reason: REASON, ...body });
  if (answered.status === 202) return { ok: true, id: String(answered.json.approval.id) };
  return { ok: false, status: answered.status, code: String(answered.json?.code), body: answered.json };
}
async function fileOk(who: Caller, door: 'session' | 'bearer', body: Record<string, unknown>): Promise<string> {
  const filed = await file(who, door, body);
  // An assertion, never a thrown error: the mutation drill reads failures at expect().
  expect({ filed: filed.ok ? 'ok' : filed.code, body: filed.ok ? null : filed.body }).toEqual({ filed: 'ok', body: null });
  return filed.ok ? filed.id : '';
}
async function decide(decider: Caller, approvalId: string, decision: 'approve' | 'deny', body: Record<string, unknown> = {}): Promise<Answer> {
  const token = await stepUp(decider, 'approval.decide', approvalId);
  return call(decider, 'POST', `/approvals/${approvalId}/${decision}`, { stepUpToken: token, ...body });
}
async function approvalRow(id: string): Promise<any> {
  return (await pool.query('SELECT * FROM approvals WHERE id = $1', [id])).rows[0];
}
async function audits(action: string, resourceId: string, outcome: 'success' | 'denied' = 'success'): Promise<any[]> {
  return (await pool.query(
    `SELECT actor_principal_id, metadata FROM audit_events WHERE action = $1 AND resource_id = $2 AND outcome = $3 ORDER BY occurred_at, id`,
    [action, resourceId, outcome])).rows;
}
async function attachmentsOf(repositoryId: string): Promise<any[]> {
  return (await pool.query('SELECT * FROM knowledge_repository_attachments WHERE repository_id = $1 ORDER BY attached_at', [repositoryId])).rows;
}
async function recordRow(id: string): Promise<any> {
  return (await pool.query('SELECT * FROM knowledge_repositories WHERE id = $1', [id])).rows[0];
}
/**
 * A statement probed against migration 178's FILE: the file is re-applied in a
 * rolled-back transaction first, so the store rules measured are the file's
 * text (a mutated trigger in the file is what the probe meets).
 */
async function storeError(sql: string, params: unknown[]): Promise<string | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // A row of a type only 179 admits (another suite on this database may have written one) cannot pass 178's CHECK.
    await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_178));
    await client.query(fs.readFileSync(FILE_178, 'utf8'));
    try { await client.query(sql, params); return null; } catch (e: any) { return `${e.code}:${String(e.message).split(':')[0]}`; }
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

// ── fixtures ──────────────────────────────────────────────────────────────────

let ADMIN: Caller;       // role admin (root)
let OPERATOR: Caller;    // an administrator session holding knowledge-repositories:admin
let REGISTRANT: Caller;  // an ordinary user, a member of the usable Group
let OWNER: Caller;       // an ordinary user who owns Project P
let GOWNER: Caller;      // an ordinary user with a live owner row in Group G
let READER: Caller;      // an ordinary user, a member of Group G
let OUTSIDER: Caller;    // an ordinary user with no relation
let REG_AGENT: Caller;   // an Agent under REGISTRANT's Account
let OP_CONN: Caller;     // OPERATOR's Connector holding knowledge-repositories:admin
let SOURCE: { id: string; revision: string };
let P: string;           // OWNER's Project
let G: string;           // a Group relevant to SOURCE
let G_IRRELEVANT: string;
let UG: string;          // the Group a credential is usable by
let G_REG: string;       // CodeMap v2 RM-1b: a Group relevant to SOURCE in which REGISTRANT holds a live owner row
let P_REG: string;       // CodeMap v2 RM-1b: REGISTRANT's own Project (the registration's Project)
let HOST_PUBLIC: string;
let HOST_PRIVATE: string;
let CREDENTIAL_ID: string;
const PUBLIC_HOST = `pub-${tag()}.example.test`;
const PRIVATE_HOST = `priv-${tag()}.example.test`;
const CREDENTIAL = `forge/rm1-${tag()}`;

async function makeKnowledgeSource(): Promise<{ id: string; revision: string }> {
  const slug = `rm1-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode, knowledge_query_endpoint, knowledge_claims_mode,
                           knowledge_subject_mode, knowledge_core_credential_ref)
     VALUES ($1, $2, '', 'service', 'published', 'direct', 'https://source.invalid/knowledge/search', 'asserted', 'direct', 'rm1-drill/core')
     RETURNING id`, [slug, `RM1 ${slug}`])).rows[0].id);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2::jsonb, $3)`,
    [id, JSON.stringify({ knowledgeSource: { protocol_version: 2, compartment_mode: 'dynamic-opaque', contentKinds: ['docs'], categories: ['drill:note'], compartments: [] } }),
      'c'.repeat(64)]);
  await pool.query(`UPDATE services SET current_descriptor_version = 1 WHERE id = $1`, [id]);
  return { id, revision: String((await pool.query('SELECT revision FROM services WHERE id = $1', [id])).rows[0].revision) };
}

async function register(who: Caller, body: Record<string, unknown>): Promise<Answer> {
  return call(who, 'POST', '/knowledge-repositories', { serviceId: SOURCE.id, ...body });
}
/**
 * CodeMap v2 RM-1b (migration 202, E961(b)): a registration now binds an
 * Owner, a Project and its Groups and is attached from creation, so the RM-1
 * cases below (attach, lock, concealment, unregister, export) run on a record
 * in the shape every record registered BEFORE 202 keeps: no attachment, no
 * Project, its registrant as its owner (202's backfill). It is written with
 * the store's own rules (the 178/202 triggers and CHECKs run); the RM-1b
 * registration itself is measured in (R) and (CM) below.
 */
async function registerOk(who: Caller, label: string, body: { url?: string; credentialRef?: string | null; branch?: string | null; quietWindow?: string | null } = {}): Promise<string> {
  const id = String((await pool.query(
    `INSERT INTO knowledge_repositories (service_id, display_name, url, branch, quiet_window, credential_ref, registrant, owner_principal_id, branch_mode, state)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, 'registered') RETURNING id`,
    [SOURCE.id, `RM1 ${label}`, body.url ?? `https://${PUBLIC_HOST}/team/${label}-${tag()}.git`, body.branch ?? null, body.quietWindow ?? null,
      body.credentialRef ?? null, who.accountId, body.branch ? 'pinned' : 'auto'])).rows[0].id);
  return id;
}

beforeAll(async () => {
  const probeDb = await pool.query('SELECT current_database() AS db');
  expect(String(probeDb.rows[0].db)).toBe(TEST_DB_NAME);
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ADMIN = await person('admin', 'admin');
  OPERATOR = await person('operator', 'operator');
  REGISTRANT = await person('registrant', 'user');
  OWNER = await person('owner', 'user');
  GOWNER = await person('gowner', 'user');
  READER = await person('reader', 'user');
  OUTSIDER = await person('outsider', 'user');
  REG_AGENT = await agentOf('reg-agent', REGISTRANT.accountId, ['knowledge-repositories:read', 'knowledge-repositories:write', 'principals:read']);
  OP_CONN = await connectorOf('op-conn', OPERATOR.accountId, ['knowledge-repositories:read', 'knowledge-repositories:write', 'knowledge-repositories:admin']);
  G = await insertGroupRow(pool, { name: `rm1-group-${tag()}` });
  G_IRRELEVANT = await insertGroupRow(pool, { name: `rm1-irrelevant-${tag()}` });
  UG = await insertGroupRow(pool, { name: `rm1-usable-${tag()}` });
  for (const member of [GOWNER, READER]) {
    await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [G, member.accountId]);
  }
  await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [UG, REGISTRANT.accountId]);
  await pool.query(`INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, 'owner')`, [G, GOWNER.accountId]);
  G_REG = await insertGroupRow(pool, { name: `rm1-registrant-group-${tag()}` });
  await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [G_REG, REGISTRANT.accountId]);
  await pool.query(`INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, 'owner')`, [G_REG, REGISTRANT.accountId]);
  SOURCE = await makeKnowledgeSource();
  await pool.query('UPDATE services SET knowledge_relevant_groups = $2::uuid[] WHERE id = $1', [SOURCE.id, [G, G_REG]]);
  const registrantProject = await call(REGISTRANT, 'POST', '/projects', { name: `rm1-registrant-project-${tag()}` });
  expect(registrantProject.status).toBe(201);
  P_REG = String(registrantProject.json.project.id);
  const created = await call(OWNER, 'POST', '/projects', { name: `rm1-project-${tag()}` });
  expect(created.status).toBe(201);
  P = String(created.json.project.id);
  // Every authenticated principal reads P (a filer names a target it reads).
  await pool.query(`UPDATE projects SET visibility = 'shared' WHERE id = $1`, [P]);
  // The Project's compartment READ grantee on SOURCE: READER.
  await pool.query(
    `INSERT INTO knowledge_compartment_grants (source_id, project_id, subject_type, subject_id, operation, consent_ref, added_by)
     VALUES ($1, $2, 'user', $3, 'read', 'rm1-drill', 'system')`, [SOURCE.id, P, OUTSIDER.accountId]);
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

// ═════════════════════════════ (D) declarations ═════════════════════════════

describe('(D) forge declarations: an administrator login session with a step-up only (design section 3.3)', () => {
  it('D1: a member, an administrator bearer and a step-up-less operator are refused, nothing written; the operator with a step-up declares', async () => {
    const body = { host: PUBLIC_HOST, schemes: ['https', 'ssh'] };
    expect((await call(REGISTRANT, 'POST', '/knowledge-repositories/forge-hosts', body)).status).toBe(403);
    const bearer = await call(OP_CONN, 'POST', '/knowledge-repositories/forge-hosts', { ...body, stepUpToken: 'x' });
    expect({ status: bearer.status, code: bearer.json?.code }).toEqual({ status: 403, code: 'FORGE_DECLARATION_REQUIRES_ADMINISTRATOR' });
    const bare = await call(OPERATOR, 'POST', '/knowledge-repositories/forge-hosts', body);
    expect({ status: bare.status, code: bare.json?.code }).toEqual({ status: 403, code: 'STEP_UP_REQUIRED' });
    expect((await pool.query('SELECT 1 FROM knowledge_forge_hosts WHERE host = $1', [PUBLIC_HOST])).rows).toHaveLength(0);
    const made = await call(OPERATOR, 'POST', '/knowledge-repositories/forge-hosts', { ...body, stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.host.declare', PUBLIC_HOST) });
    expect(made.status).toBe(201);
    HOST_PUBLIC = String(made.json.forgeHost.id);
    expect((await audits('knowledge.forge.host.declare', HOST_PUBLIC)).length).toBe(1);
    const priv = await call(OPERATOR, 'POST', '/knowledge-repositories/forge-hosts', {
      host: PRIVATE_HOST, schemes: ['https'], requireCredential: true, allowPrivateAddress: true,
      stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.host.declare', PRIVATE_HOST),
    });
    expect(priv.status).toBe(201);
    HOST_PRIVATE = String(priv.json.forgeHost.id);
    // Every refused declaration was audited as denied, by its code.
    const denied = (await pool.query(
      `SELECT metadata->>'refusal' AS code FROM audit_events WHERE action = 'knowledge.forge.host.declare' AND outcome = 'denied'
          AND actor_principal_id = ANY($1::uuid[]) ORDER BY occurred_at`, [[OPERATOR.principalId, OP_CONN.principalId]])).rows.map((r: any) => r.code);
    expect(denied).toEqual(['FORGE_DECLARATION_REQUIRES_ADMINISTRATOR', 'STEP_UP_REQUIRED']);
  });

  it('D2: a credential reference names a declared host, prefixes on it, usableBy and the ceiling; a widening is its own audited change', async () => {
    const body = { name: CREDENTIAL, host: HOST_PRIVATE, allowedUrlPrefixes: [`https://${PRIVATE_HOST}/team/`], usableBy: [UG], audienceCeiling: { groups: [G], projects: [] } };
    const wrongHost = await call(OPERATOR, 'POST', '/knowledge-repositories/forge-credentials', {
      ...body, allowedUrlPrefixes: [`https://${PUBLIC_HOST}/team/`], stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.credential.declare', CREDENTIAL),
    });
    expect({ status: wrongHost.status, code: wrongHost.json?.code }).toEqual({ status: 422, code: 'FORGE_CREDENTIAL_INVALID' });
    const made = await call(OPERATOR, 'POST', '/knowledge-repositories/forge-credentials', {
      ...body, stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.credential.declare', CREDENTIAL),
    });
    expect(made.status).toBe(201);
    CREDENTIAL_ID = String(made.json.forgeCredential.id);
    expect(made.json.forgeCredential.audienceCeiling).toEqual({ groups: [G], projects: [] });
    const listed = await call(REGISTRANT, 'GET', '/knowledge-repositories/forge-credentials');
    expect(listed.json.forgeCredentials.map((c: any) => c.name)).toContain(CREDENTIAL);
    const declared = await audits('knowledge.forge.credential.declare', CREDENTIAL_ID);
    expect(declared.length).toBe(1);
    // A change without a step-up is refused and changes nothing (the ceiling is a declaration, never a side effect).
    const bare = await call(OPERATOR, 'PATCH', `/knowledge-repositories/forge-credentials/${CREDENTIAL_ID}`, { audienceCeiling: { groups: [G], projects: [] } });
    expect({ status: bare.status, code: bare.json?.code }).toEqual({ status: 403, code: 'STEP_UP_REQUIRED' });
    expect(await audits('knowledge.forge.credential.change', CREDENTIAL_ID)).toHaveLength(0);
  });
});

// ═════════════════════════════ (R) the record ═════════════════════════════

describe('(R) the record: register on a declared host (design sections 3.1-3.3)', () => {
  it('R1: every refusal by name, nothing written', async () => {
    const before = Number((await pool.query('SELECT count(*)::int AS n FROM knowledge_repositories')).rows[0].n);
    // CodeMap v2 RM-1b: every case carries the Owner + Project + Group binding, so each refusal is its own.
    const bind = { ownerPrincipalId: REGISTRANT.accountId, projectId: P_REG, groupIds: [G_REG] };
    const cases: Array<[Caller, Record<string, unknown>, number, string]> = [
      [REGISTRANT, { displayName: 'x', url: 'https://undeclared.example.test/a.git', ...bind }, 422, 'REPOSITORY_HOST_NOT_DECLARED'],
      [REGISTRANT, { displayName: 'x', url: `https://${PRIVATE_HOST}/team/a.git`, ...bind }, 422, 'REPOSITORY_CREDENTIAL_REQUIRED'],
      [OUTSIDER, { displayName: 'x', url: `https://${PRIVATE_HOST}/team/a.git`, credentialRef: CREDENTIAL, ...bind }, 403, 'REPOSITORY_CREDENTIAL_NOT_USABLE'],
      [REGISTRANT, { displayName: 'x', url: `https://${PRIVATE_HOST}/other/a.git`, credentialRef: CREDENTIAL, ...bind }, 422, 'REPOSITORY_CREDENTIAL_SCOPE'],
      [REGISTRANT, { displayName: 'x', url: `https://${PUBLIC_HOST}/a.git`, steward: REGISTRANT.accountId, ...bind }, 400, 'UNKNOWN_FIELD'],
      [REGISTRANT, { displayName: 'x', url: `https://${PUBLIC_HOST}/a.git`, intervalHours: 200, ...bind }, 422, 'REPOSITORY_FIELD_INVALID'],
      [REGISTRANT, { displayName: 'x', url: 'ftp://a.example.test/x', ...bind }, 422, 'UNSUPPORTED_SCHEME'],
      [REGISTRANT, { displayName: 'x', url: `https://user:pw@${PUBLIC_HOST}/a.git`, ...bind }, 422, 'EMBEDDED_CREDENTIAL_FORBIDDEN'],
      // RM-1b (section 4.2): the binding is mandatory, and the Groups lie inside the ceiling (G_REG is outside [G]).
      [REGISTRANT, { displayName: 'x', url: `https://${PUBLIC_HOST}/a.git` }, 422, 'REPOSITORY_BINDING_REQUIRED'],
      [REGISTRANT, { displayName: 'x', url: `https://${PRIVATE_HOST}/team/a.git`, credentialRef: CREDENTIAL, ...bind }, 422, 'REPOSITORY_CEILING'],
      [REGISTRANT, { displayName: 'x', url: `https://${PUBLIC_HOST}/a.git`, ...bind, groupIds: [G] }, 403, 'REPOSITORY_REGISTRATION_STANDING'],
    ];
    for (const [who, body, status, code] of cases) {
      const answered = await register(who, body);
      expect({ code, got: answered.json?.code, status: answered.status }).toEqual({ code, got: code, status });
    }
    const unknownService = await call(REGISTRANT, 'POST', '/knowledge-repositories', { serviceId: crypto.randomUUID(), displayName: 'x', url: `https://${PUBLIC_HOST}/a.git`, ...bind });
    expect(unknownService.json?.code).toBe('REPOSITORY_SERVICE_NOT_FOUND');
    expect(Number((await pool.query('SELECT count(*)::int AS n FROM knowledge_repositories')).rows[0].n)).toBe(before);
    expect((await pool.query(`SELECT 1 FROM audit_events WHERE action = 'knowledge.repository.register' AND outcome = 'denied'
                                AND actor_principal_id = $1`, [REGISTRANT.principalId])).rows.length).toBeGreaterThanOrEqual(6);
  });

  it('R2: a person registers with defaults (CodeMap v2 RM-1b: bound to an Owner, a Project and a Group, attached from creation); an Agent registers for its Account; a usable credential admits a private URL', async () => {
    const bind = { ownerPrincipalId: REGISTRANT.accountId, projectId: P_REG, groupIds: [G_REG] };
    const answered = await register(REGISTRANT, { displayName: 'RM1 public', url: `https://${PUBLIC_HOST}/team/public.git`, ...bind });
    expect(answered.status).toBe(201);
    const view = answered.json.repository;
    expect([view.state, view.intervalHours, view.branch, view.quietWindow, view.credentialRef, view.enabled, view.registrant,
      view.ownerPrincipalId, view.projectId, view.branchMode, view.extraBranches, view.releaseGlobs, view.maxTrackedBranches,
      view.attachments.map((a: any) => [a.targetType, a.targetId]), view.locked, view.sync.state])
      .toEqual(['active', 24, null, null, null, true, REGISTRANT.accountId, REGISTRANT.accountId, P_REG, 'auto', [], [], 3,
        [['group', G_REG]], true, 'pending']);
    expect((await audits('knowledge.repository.register', view.id)).length).toBe(1);
    const viaAgent = await register(REG_AGENT, { displayName: 'RM1 agent', url: `https://${PUBLIC_HOST}/team/agent.git`, ...bind });
    expect({ status: viaAgent.status, code: viaAgent.json?.code, targetType: viaAgent.json?.file?.targetType })
      .toEqual({ status: 403, code: 'BEARER_ACT_REQUIRES_SESSION', targetType: 'knowledge.repository_register' });
    const regReqId = await fileOk(REG_AGENT, 'bearer', { targetType: viaAgent.json.file.targetType, targetId: viaAgent.json.file.targetId, change: viaAgent.json.file.change });
    // RF-1 (design 3.7 / section 8.3): a register is decided by root or an administrator; the
    // registering Account's own non-administrator session never decides its Agent's request.
    const selfDecided = await decide(REGISTRANT, regReqId, 'approve');
    expect([selfDecided.status, selfDecided.json?.code]).toEqual([403, 'SELF_DECISION_REFUSED']);
    const decided = await decide(OPERATOR, regReqId, 'approve');
    expect(decided.status).toBe(200);
    const agentRepoId = String(decided.json.approval.change.appliedEffect.repositoryId);
    const agentRepo = await call(REGISTRANT, 'GET', `/knowledge-repositories/${agentRepoId}`);
    expect(agentRepo.json.repository.registrant).toBe(REGISTRANT.accountId);
    // A usable credential admits a private URL; its ceiling ([G]) is never waived, so only a Group inside it is bound.
    // An administrator session holds the registration standing for G (REGISTRANT owns no row in G).
    await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local') ON CONFLICT DO NOTHING`, [UG, OPERATOR.accountId]);
    const priv = await register(OPERATOR, { displayName: 'RM1 private', url: `https://${PRIVATE_HOST}/team/private.git`, credentialRef: CREDENTIAL,
      branch: 'main', quietWindow: '22:00-06:00', ownerPrincipalId: REGISTRANT.accountId, projectId: P_REG, groupIds: [G] });
    expect({ status: priv.status, code: priv.json?.code }).toEqual({ status: 201, code: undefined });
    expect([priv.json.repository.branchMode, priv.json.repository.ownerPrincipalId, priv.json.repository.registrant])
      .toEqual(['pinned', REGISTRANT.accountId, OPERATOR.accountId]);
  });
});

// ═════════════════════════════ (A) attach / (I) immutability / (C) concealment ═════════════════════════════

describe('(A) attach: two authorities and the ceiling (design section 3.4)', () => {
  it('A1: a direct attach needs both authorities on a login session with a step-up', async () => {
    const mine = await registerOk(REGISTRANT, 'a1');
    const onlyRecord = await call(REGISTRANT, 'POST', `/knowledge-repositories/${mine}/attachments`, { project: P, stepUpToken: await stepUp(REGISTRANT, 'knowledge.repository.attach', mine) });
    expect({ status: onlyRecord.status, code: onlyRecord.json?.code }).toEqual({ status: 403, code: 'REPOSITORY_ATTACH_NEEDS_BOTH_AUTHORITIES' });
    const ownersOwn = await registerOk(OWNER, 'a1-owner');
    const bare = await call(OWNER, 'POST', `/knowledge-repositories/${ownersOwn}/attachments`, { project: P });
    expect({ status: bare.status, code: bare.json?.code }).toEqual({ status: 403, code: 'STEP_UP_REQUIRED' });
    const ownerBearer = await connectorOf('owner-conn', OWNER.accountId, ['knowledge-repositories:read', 'knowledge-repositories:write']);
    const bearer = await call(ownerBearer, 'POST', `/knowledge-repositories/${ownersOwn}/attachments`, { project: P, stepUpToken: 'x' });
    expect({ status: bearer.status, code: bearer.json?.code }).toEqual({ status: 403, code: 'REPOSITORY_ATTACH_REQUIRES_SESSION' });
    expect(await attachmentsOf(ownersOwn)).toHaveLength(0);
    const made = await call(OWNER, 'POST', `/knowledge-repositories/${ownersOwn}/attachments`, { project: P, stepUpToken: await stepUp(OWNER, 'knowledge.repository.attach', ownersOwn) });
    expect(made.status).toBe(201);
    expect((await recordRow(ownersOwn)).state).toBe('active');
    const decided = await audits('knowledge.repository.attach.decide', ownersOwn);
    expect(decided.map((row) => [row.metadata.direct, row.metadata.targetType, row.metadata.targetId])).toEqual([[true, 'project', P]]);
    expect((await audits('knowledge.repository.attach.decide', mine, 'denied')).map((row) => row.metadata.refusal)).toContain('REPOSITORY_ATTACH_NEEDS_BOTH_AUTHORITIES');
  });

  it('A2: a Group must be relevant to the Service; the credential ceiling is never waived, in the service and in the store', async () => {
    const own = await registerOk(OPERATOR, 'a2');
    const irrelevant = await call(OPERATOR, 'POST', `/knowledge-repositories/${own}/attachments`, { group: G_IRRELEVANT, stepUpToken: await stepUp(OPERATOR, 'knowledge.repository.attach', own) });
    expect(irrelevant.json?.code).toBe('REPOSITORY_GROUP_NOT_RELEVANT');
    const priv = await registerOk(REGISTRANT, 'a2-private', { url: `https://${PRIVATE_HOST}/team/a2-${tag()}.git`, credentialRef: CREDENTIAL });
    const outside = await file(REGISTRANT, 'session', { targetType: ATTACH, targetId: priv, change: { project: P } });
    expect(outside.ok ? 'filed' : outside.code).toBe('REPOSITORY_CEILING');
    expect(await storeError('INSERT INTO knowledge_repository_attachments (repository_id, target_type, target_id, attached_by) VALUES ($1, $2, $3, $4)',
      [priv, 'project', P, ADMIN.accountId])).toBe('23514:REPOSITORY_CEILING');
    // Inside the ceiling the store admits it (the service adds the two authorities).
    expect(await storeError('INSERT INTO knowledge_repository_attachments (repository_id, target_type, target_id, attached_by) VALUES ($1, $2, $3, $4)',
      [priv, 'group', G, ADMIN.accountId])).toBeNull();
  });

  it('A3: the registrant files; it cannot decide its own request, nor can an outsider; the Project owner decides, once, with the decision step-up', async () => {
    const repo = await registerOk(REGISTRANT, 'a3');
    const id = await fileOk(REGISTRANT, 'session', { targetType: ATTACH, targetId: repo, change: { project: P } });
    const row = await approvalRow(id);
    expect([row.status, row.target_type, row.target_id, row.grantee_principal_id]).toEqual(['pending', ATTACH, repo, null]);
    expect((await audits('knowledge.repository.attach.request', repo)).map((r) => r.metadata.approvalId)).toEqual([id]);
    // Pending: the lock holds already (section 3.5).
    const locked = await call(REGISTRANT, 'PATCH', `/knowledge-repositories/${repo}`, { url: `https://${PUBLIC_HOST}/team/moved.git` });
    // The service answers first, naming the field (the store's trigger is the backstop).
    expect({ status: locked.status, code: locked.json?.code, field: locked.json?.field }).toEqual({ status: 422, code: 'REPOSITORY_LOCKED', field: 'url' });
    const self = await decide(REGISTRANT, id, 'approve');
    expect(self.status).toBe(403);
    const outsider = await decide(OUTSIDER, id, 'approve');
    expect([403, 404]).toContain(outsider.status);
    expect((await approvalRow(id)).status).toBe('pending');
    const approved = await decide(OWNER, id, 'approve');
    expect({ status: approved.status, body: approved.json?.code }).toEqual({ status: 200, body: undefined });
    const attached = await attachmentsOf(repo);
    expect(attached.map((a) => [a.target_type, String(a.target_id), String(a.approval_id), String(a.attached_by)])).toEqual([['project', P, id, OWNER.accountId]]);
    const decidedRow = await approvalRow(id);
    expect([decidedRow.status, decidedRow.decider_standing, decidedRow.applied_effect.targetId]).toEqual(['approved', 'owner', P]);
    expect((await audits('knowledge.repository.attach.decide', repo)).map((r) => [r.metadata.direct, r.metadata.approvalId])).toEqual([[false, id]]);
  });

  it('A4: a Group owner decides a Group attach an Agent filed; then the target owner, now a reader, files and the registrant decides', async () => {
    const group = await registerOk(REGISTRANT, 'a4-group');
    const viaAgent = await fileOk(REG_AGENT, 'bearer', { targetType: ATTACH, targetId: group, change: { group: G } });
    expect([403, 404]).toContain((await decide(OWNER, viaAgent, 'approve')).status);
    const byGroupOwner = await decide(GOWNER, viaAgent, 'approve');
    expect(byGroupOwner.status).toBe(200);
    expect((await approvalRow(viaAgent)).decider_standing).toBe('group-owner');
    expect((await attachmentsOf(group)).map((a) => [a.target_type, String(a.target_id)])).toEqual([['group', G]]);
    // A filer names a record it reads: before OWNER reads the map, its filing answers as an unknown record.
    const blind = await file(OWNER, 'session', { targetType: ATTACH, targetId: group, change: { project: P } });
    expect(blind.ok ? 'filed' : blind.code).toBe('TARGET_NOT_FOUND');
    await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [G, OWNER.accountId]);
    const byOwner = await fileOk(OWNER, 'session', { targetType: ATTACH, targetId: group, change: { project: P } });
    // CodeMap v2 RM-1b (design v2 section 4.2): a live owner of an ATTACHED Group (a Steward of G) now holds the record
    // authority, the one OWNER lacks, so GOWNER decides; before RM-1b it held neither and the registrant decided.
    expect((await decide(GOWNER, byOwner, 'approve')).status).toBe(200);
    expect((await attachmentsOf(group)).map((a) => a.target_type).sort()).toEqual(['group', 'project']);
  });

  it('A5: the ceiling is re-checked at decide: narrowed after filing, the request lapses and nothing is attached; a denial is audited', async () => {
    const priv = await registerOk(REGISTRANT, 'a5', { url: `https://${PRIVATE_HOST}/team/a5-${tag()}.git`, credentialRef: CREDENTIAL });
    const id = await fileOk(REGISTRANT, 'session', { targetType: ATTACH, targetId: priv, change: { group: G } });
    const narrowed = await call(OPERATOR, 'PATCH', `/knowledge-repositories/forge-credentials/${CREDENTIAL_ID}`, {
      audienceCeiling: { groups: [], projects: [] }, stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.credential.change', CREDENTIAL_ID),
    });
    expect(narrowed.status).toBe(200);
    const lapsed = await decide(GOWNER, id, 'approve');
    expect({ status: lapsed.status, code: lapsed.json?.code }).toEqual({ status: 409, code: 'EDIT_STALE' });
    expect((await approvalRow(id)).status).toBe('lapsed');
    expect(await attachmentsOf(priv)).toHaveLength(0);
    // Widening back is its own audited declaration (never part of an attach).
    const widened = await call(OPERATOR, 'PATCH', `/knowledge-repositories/forge-credentials/${CREDENTIAL_ID}`, {
      audienceCeiling: { groups: [G], projects: [] }, stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.credential.change', CREDENTIAL_ID),
    });
    expect(widened.status).toBe(200);
    const changes = await audits('knowledge.forge.credential.change', CREDENTIAL_ID);
    expect(changes.map((row) => row.metadata.ceilingWidened)).toEqual([false, true]);
    // A denial.
    const again = await fileOk(REGISTRANT, 'session', { targetType: ATTACH, targetId: priv, change: { group: G } });
    expect((await decide(GOWNER, again, 'deny', { reason: 'not this one' })).status).toBe(200);
    expect((await audits('knowledge.repository.attach.decide', priv)).map((r) => r.metadata.decision)).toEqual(['deny']);
  });
});

describe('(A6) the decider arm: a visible decider who lacks the missing authority is refused (design section 3.4)', () => {
  it('A6: a Group manager sees a request on a Group-owned Project but does not decide it; the Group owner does', async () => {
    const p2 = String((await call(OWNER, 'POST', '/projects', { name: `rm1-group-project-${tag()}` })).json.project.id);
    await pool.query(`UPDATE projects SET owner_principal_id = $2, visibility = 'shared' WHERE id = $1`, [p2, G]);
    const manager = await person('manager', 'user');
    await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [G, manager.accountId]);
    await pool.query(`INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, 'manager')`, [G, manager.accountId]);
    const repo = await registerOk(REGISTRANT, 'a6');
    const id = await fileOk(REGISTRANT, 'session', { targetType: ATTACH, targetId: repo, change: { project: p2 } });
    const refused = await decide(manager, id, 'approve');
    expect({ status: refused.status, code: refused.json?.code }).toEqual({ status: 403, code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
    expect(await attachmentsOf(repo)).toHaveLength(0);
    expect((await decide(GOWNER, id, 'approve')).status).toBe(200);
    expect((await attachmentsOf(repo)).map((a) => String(a.target_id))).toEqual([p2]);
  });
});

describe('(A7) the requester is credited with its own authority only (design section 3.4, section 5.2 rule 3)', () => {
  it("A7: a Connector of an administrator Account, without knowledge-repositories:admin, files an attach of someone else's record; a target owner alone cannot approve it", async () => {
    const repo = await registerOk(REGISTRANT, 'a7');
    const first = await fileOk(REGISTRANT, 'session', { targetType: ATTACH, targetId: repo, change: { group: G } });
    expect((await decide(GOWNER, first, 'approve')).status).toBe(200);
    // The administrator Account reads the map as a member of G; its Connector carries no :admin.
    await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [G, ADMIN.accountId]);
    const adminConn = await connectorOf('admin-conn', ADMIN.accountId, ['knowledge-repositories:read', 'knowledge-repositories:write']);
    const id = await fileOk(adminConn, 'bearer', { targetType: ATTACH, targetId: repo, change: { project: P } });
    const refused = await decide(OWNER, id, 'approve');
    expect({ status: refused.status, code: refused.json?.code }).toEqual({ status: 403, code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
    expect((await attachmentsOf(repo)).map((a) => a.target_type)).toEqual(['group']);
    expect((await approvalRow(id)).status).toBe('pending');
  });

  it("A8: a requester holding only the target authority is not decided by another holder of only the target authority; the registrant decides", async () => {
    const p3 = String((await call(OWNER, 'POST', '/projects', { name: `rm1-group-project-${tag()}` })).json.project.id);
    await pool.query(`UPDATE projects SET owner_principal_id = $2, visibility = 'shared' WHERE id = $1`, [p3, G]);
    const second = await person('gowner2', 'user');
    await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [G, second.accountId]);
    await pool.query(`INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, 'owner')`, [G, second.accountId]);
    const repo = await registerOk(REGISTRANT, 'a8');
    // CodeMap v2 RM-1b (design v2 section 4.2): a live owner of an ATTACHED Group holds the record authority, so the
    // map is shared through G_REG, where GOWNER is a plain member: it reads the map and holds (T) on p3 only, as before.
    await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local') ON CONFLICT DO NOTHING`, [G_REG, GOWNER.accountId]);
    const first = await call(REGISTRANT, 'POST', `/knowledge-repositories/${repo}/attachments`, { group: G_REG, stepUpToken: await stepUp(REGISTRANT, 'knowledge.repository.attach', repo) });
    expect(first.status).toBe(201);
    // GOWNER (a live owner of the Group that owns p3) reads the map and files: it holds (T) only.
    const id = await fileOk(GOWNER, 'session', { targetType: ATTACH, targetId: repo, change: { project: p3 } });
    const refused = await decide(second, id, 'approve');
    expect({ status: refused.status, code: refused.json?.code }).toEqual({ status: 403, code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
    expect((await attachmentsOf(repo)).map((a) => a.target_type)).toEqual(['group']);
    expect((await decide(REGISTRANT, id, 'approve')).status).toBe(200);
    expect((await attachmentsOf(repo)).map((a) => a.target_type).sort()).toEqual(['group', 'project']);
  });
});

describe('(I) immutability (design section 3.5)', () => {
  it('I1: url, branch and credentialRef are frozen once attached, in the service and in the store; the other fields still change', async () => {
    const repo = await registerOk(OWNER, 'i1');
    expect((await call(OWNER, 'PATCH', `/knowledge-repositories/${repo}`, { branch: 'develop' })).status).toBe(200);
    await call(OWNER, 'POST', `/knowledge-repositories/${repo}/attachments`, { project: P, stepUpToken: await stepUp(OWNER, 'knowledge.repository.attach', repo) });
    for (const body of [{ url: `https://${PUBLIC_HOST}/team/else.git` }, { branch: 'main' }, { credentialRef: CREDENTIAL }]) {
      const answered = await call(OWNER, 'PATCH', `/knowledge-repositories/${repo}`, body);
      expect({ body, code: answered.json?.code, status: answered.status }).toEqual({ body, code: 'REPOSITORY_LOCKED', status: 422 });
    }
    expect(await storeError('UPDATE knowledge_repositories SET branch = $2 WHERE id = $1', [repo, 'main'])).toBe('23514:REPOSITORY_LOCKED');
    expect(await storeError('UPDATE knowledge_repositories SET registrant = $2 WHERE id = $1', [repo, ADMIN.accountId])).toBe('23514:REPOSITORY_LOCKED');
    const ok = await call(OWNER, 'PATCH', `/knowledge-repositories/${repo}`, { displayName: 'RM1 renamed', intervalHours: 6, quietWindow: '01:00-02:00', enabled: false });
    expect([ok.status, ok.json.repository.state, ok.json.repository.intervalHours]).toEqual([200, 'disabled', 6]);
    expect((await audits('knowledge.repository.update', repo)).map((r) => r.metadata.fields)).toEqual([['branch'], ['displayName', 'enabled', 'intervalHours', 'quietWindow']]);
  });
});

describe('(C) concealment and readers (design sections 3.2 N6 and 4.1)', () => {
  it('C1: an unreadable record answers exactly as an unknown id; lists hold readable records only; a detach removes the reader', async () => {
    const repo = await registerOk(REGISTRANT, 'c1');
    const unknown = await call(READER, 'GET', `/knowledge-repositories/${crypto.randomUUID()}`);
    const hidden = await call(READER, 'GET', `/knowledge-repositories/${repo}`);
    expect([hidden.status, hidden.text]).toEqual([unknown.status, unknown.text]);
    expect(unknown.status).toBe(404);
    expect((await call(READER, 'GET', '/knowledge-repositories')).json.repositories.map((r: any) => r.id)).not.toContain(repo);
    // Readers come from attachments: a Group attachment makes G's members readers.
    const id = await fileOk(REGISTRANT, 'session', { targetType: ATTACH, targetId: repo, change: { group: G } });
    expect((await decide(GOWNER, id, 'approve')).status).toBe(200);
    const read = await call(READER, 'GET', `/knowledge-repositories/${repo}`);
    expect(read.status).toBe(200);
    expect(read.json.repository.exportStatus).toBeUndefined();
    expect((await call(READER, 'GET', '/knowledge-repositories')).json.repositories.map((r: any) => r.id)).toContain(repo);
    // A reader is not the registrant: it changes nothing.
    const refused = await call(READER, 'PATCH', `/knowledge-repositories/${repo}`, { displayName: 'mine now' });
    expect({ status: refused.status, code: refused.json?.code }).toEqual({ status: 403, code: 'REPOSITORY_NOT_REGISTRANT' });
    // Administrators read every record.
    expect((await call(ADMIN, 'GET', `/knowledge-repositories/${repo}`)).status).toBe(200);
    // Detach by the target's authority; the reader is gone.
    const attachment = (await attachmentsOf(repo))[0];
    expect((await call(OUTSIDER, 'DELETE', `/knowledge-repositories/${repo}/attachments/${attachment.id}`)).status).toBe(404);
    expect((await call(GOWNER, 'DELETE', `/knowledge-repositories/${repo}/attachments/${attachment.id}`)).status).toBe(200);
    expect((await call(READER, 'GET', `/knowledge-repositories/${repo}`)).status).toBe(404);
    expect((await recordRow(repo)).state).toBe('registered');
    expect((await audits('knowledge.repository.detach', repo)).map((r) => r.metadata.targetType)).toEqual(['group']);
  });

  it('C3: an expired compartment read grant confers no read of the map; an unexpired one does', async () => {
    const repo = await registerOk(REGISTRANT, 'c3');
    const id = await fileOk(REGISTRANT, 'session', { targetType: ATTACH, targetId: repo, change: { project: P } });
    expect((await decide(OWNER, id, 'approve')).status).toBe(200);
    const lapsed = await person('lapsed', 'user');
    const current = await person('current', 'user');
    await pool.query(
      `INSERT INTO knowledge_compartment_grants (source_id, project_id, subject_type, subject_id, operation, consent_ref, added_by, added_at, expires_at)
       VALUES ($1, $2, 'user', $3, 'read', 'rm1-expired', 'system', now() - interval '2 hours', now() - interval '1 hour'),
              ($1, $2, 'user', $4, 'read', 'rm1-current', 'system', now() - interval '2 hours', now() + interval '1 hour')`,
      [SOURCE.id, P, lapsed.accountId, current.accountId]);
    expect((await call(lapsed, 'GET', `/knowledge-repositories/${repo}`)).status).toBe(404);
    expect((await call(current, 'GET', `/knowledge-repositories/${repo}`)).status).toBe(200);
  });

  it('C2: a Project attachment makes that compartment\'s read grantees readers', async () => {
    const repo = await registerOk(REGISTRANT, 'c2');
    expect((await call(OUTSIDER, 'GET', `/knowledge-repositories/${repo}`)).status).toBe(404);
    const id = await fileOk(REGISTRANT, 'session', { targetType: ATTACH, targetId: repo, change: { project: P } });
    expect((await decide(OWNER, id, 'approve')).status).toBe(200);
    expect((await call(OUTSIDER, 'GET', `/knowledge-repositories/${repo}`)).status).toBe(200);
    // CodeMap v2 RM-1b (design v2 section 4.2, B5): an EXPLICIT Project attachment expands to the Project's read-bearing
    // Accounts with 197 parity, its person owner included, so OWNER now reads the map; it still detaches directly.
    expect((await call(OWNER, 'GET', `/knowledge-repositories/${repo}`)).status).toBe(200);
    const attachment = (await attachmentsOf(repo))[0];
    expect((await call(OWNER, 'DELETE', `/knowledge-repositories/${repo}/attachments/${attachment.id}`)).status).toBe(200);
    expect((await call(OUTSIDER, 'GET', `/knowledge-repositories/${repo}`)).status).toBe(404);
  });

  it('C4: a dormant attachment (outside narrowed credential ceiling or dropped from Service relevant Groups) confers no read', async () => {
    const priv = await registerOk(REGISTRANT, 'c4-dormant', { url: `https://${PRIVATE_HOST}/team/c4-${tag()}.git`, credentialRef: CREDENTIAL });
    const attachId = await fileOk(REGISTRANT, 'session', { targetType: ATTACH, targetId: priv, change: { group: G } });
    expect((await decide(GOWNER, attachId, 'approve')).status).toBe(200);
    expect((await call(READER, 'GET', `/knowledge-repositories/${priv}`)).status).toBe(200);
    expect((await call(READER, 'GET', `/code-map/repos/${priv}/status`)).status).toBe(503);

    // Narrow the credential ceiling -> attachment remains on the row, dormant: READER is concealed; registrant still reads.
    expect((await call(OPERATOR, 'PATCH', `/knowledge-repositories/forge-credentials/${CREDENTIAL_ID}`, {
      audienceCeiling: { groups: [], projects: [] }, stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.credential.change', CREDENTIAL_ID),
    })).status).toBe(200);
    expect((await call(READER, 'GET', `/knowledge-repositories/${priv}`)).status).toBe(404);
    expect((await call(READER, 'GET', `/code-map/repos/${priv}/status`)).status).toBe(404);
    expect((await call(READER, 'GET', '/knowledge-repositories')).json.repositories.map((r: any) => r.id)).not.toContain(priv);
    expect((await call(REGISTRANT, 'GET', `/knowledge-repositories/${priv}`)).status).toBe(200);

    // Widen back -> READER reads again.
    expect((await call(OPERATOR, 'PATCH', `/knowledge-repositories/forge-credentials/${CREDENTIAL_ID}`, {
      audienceCeiling: { groups: [G], projects: [] }, stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.credential.change', CREDENTIAL_ID),
    })).status).toBe(200);
    expect((await call(READER, 'GET', `/knowledge-repositories/${priv}`)).status).toBe(200);

    // Remove G from the Service's relevant Groups -> attachment is dormant for relevance too.
    await pool.query('UPDATE services SET knowledge_relevant_groups = $2::uuid[] WHERE id = $1', [SOURCE.id, [G_REG]]);
    try {
      expect((await call(READER, 'GET', `/knowledge-repositories/${priv}`)).status).toBe(404);
      expect((await call(READER, 'GET', `/code-map/repos/${priv}/status`)).status).toBe(404);
      expect((await call(READER, 'GET', '/knowledge-repositories')).json.repositories.map((r: any) => r.id)).not.toContain(priv);
    } finally {
      await pool.query('UPDATE services SET knowledge_relevant_groups = $2::uuid[] WHERE id = $1', [SOURCE.id, [G, G_REG]]);
    }
    expect((await call(READER, 'GET', `/knowledge-repositories/${priv}`)).status).toBe(200);
  });

  it('C5: GET /knowledge-repositories supports limit/offset pagination and forge-credentials validates ceiling id lists strictly', async () => {
    await registerOk(REGISTRANT, 'c5-page-1');
    await registerOk(REGISTRANT, 'c5-page-2');
    await registerOk(REGISTRANT, 'c5-page-3');
    const full = await call(REGISTRANT, 'GET', '/knowledge-repositories');
    const allIds = full.json.repositories.map((r: any) => r.id);
    expect(allIds.length).toBeGreaterThanOrEqual(3);

    const page1 = await call(REGISTRANT, 'GET', '/knowledge-repositories?limit=2&offset=0');
    expect(page1.status).toBe(200);
    expect(page1.json.repositories.map((r: any) => r.id)).toEqual(allIds.slice(0, 2));
    expect(page1.json.total).toBe(allIds.length);
    expect(page1.json.hasMore).toBe(true);
    expect(page1.json.nextOffset).toBe(2);

    const page2 = await call(REGISTRANT, 'GET', '/knowledge-repositories?limit=2&offset=2');
    expect(page2.status).toBe(200);
    expect(page2.json.repositories.map((r: any) => r.id)).toEqual(allIds.slice(2, 4));
    expect(page2.json.total).toBe(allIds.length);

    for (const bad of ['limit=0', 'limit=201', 'offset=-1', 'limit=abc']) {
      const invalid = await call(REGISTRANT, 'GET', `/knowledge-repositories?${bad}`);
      expect({ bad, status: invalid.status, code: invalid.json?.code }).toEqual({ bad, status: 400, code: 'REPOSITORY_FIELD_INVALID' });
    }

    const baseCred = {
      name: `forge/c5-invalid-${tag()}`, host: HOST_PRIVATE, allowedUrlPrefixes: [`https://${PRIVATE_HOST}/team/`],
    };
    const nullCeiling = await call(OPERATOR, 'POST', '/knowledge-repositories/forge-credentials', {
      ...baseCred, usableBy: [UG], audienceCeiling: { groups: null, projects: [] },
      stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.credential.declare', baseCred.name),
    });
    expect({ status: nullCeiling.status, code: nullCeiling.json?.code, field: nullCeiling.json?.field })
      .toEqual({ status: 422, code: 'FORGE_CREDENTIAL_INVALID', field: 'audienceCeiling.groups' });

    const nullUsable = await call(OPERATOR, 'POST', '/knowledge-repositories/forge-credentials', {
      ...baseCred, usableBy: null, audienceCeiling: { groups: [G], projects: [] },
      stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.credential.declare', baseCred.name),
    });
    expect({ status: nullUsable.status, code: nullUsable.json?.code, field: nullUsable.json?.field })
      .toEqual({ status: 422, code: 'FORGE_CREDENTIAL_INVALID', field: 'usableBy' });

    const missingCeilingGroup = await call(OPERATOR, 'POST', '/knowledge-repositories/forge-credentials', {
      ...baseCred, usableBy: [UG], audienceCeiling: { groups: [crypto.randomUUID()], projects: [] },
      stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.credential.declare', baseCred.name),
    });
    expect({ status: missingCeilingGroup.status, code: missingCeilingGroup.json?.code, field: missingCeilingGroup.json?.field })
      .toEqual({ status: 422, code: 'FORGE_CREDENTIAL_INVALID', field: 'audienceCeiling' });
  });
});

// ═════════════════════════════ (U) unregister and erase ═════════════════════════════

describe('(U) unregister and erase (design sections 9.1-9.2)', () => {
  let gone: string;
  it('U1: unregister directly: a login session with a step-up, registrant or administrator; the record becomes terminal and its attachments go', async () => {
    gone = await registerOk(REGISTRANT, 'u1');
    const id = await fileOk(REGISTRANT, 'session', { targetType: ATTACH, targetId: gone, change: { group: G } });
    expect((await decide(GOWNER, id, 'approve')).status).toBe(200);
    const bearer = await call(REG_AGENT, 'POST', `/knowledge-repositories/${gone}/unregister`, { stepUpToken: 'x' });
    expect(bearer.json?.code).toBe('REPOSITORY_UNREGISTER_REQUIRES_SESSION');
    expect((await call(READER, 'POST', `/knowledge-repositories/${gone}/unregister`, {})).json?.code).toBe('REPOSITORY_NOT_REGISTRANT');
    const erasedEarly = await file(REGISTRANT, 'session', { targetType: ERASE, targetId: gone, change: {} });
    expect(erasedEarly.ok ? 'filed' : erasedEarly.code).toBe('REPOSITORY_NOT_UNREGISTERED');
    const done = await call(REGISTRANT, 'POST', `/knowledge-repositories/${gone}/unregister`, { stepUpToken: await stepUp(REGISTRANT, 'knowledge.repository.unregister', gone) });
    expect([done.status, done.json?.detached]).toEqual([200, 1]);
    const row = await recordRow(gone);
    expect([row.state, row.unregistered_at !== null]).toEqual(['unregistered', true]);
    expect(await attachmentsOf(gone)).toHaveLength(0);
    expect((await call(REGISTRANT, 'PATCH', `/knowledge-repositories/${gone}`, { displayName: 'back' })).json?.code).toBe('REPOSITORY_UNREGISTERED');
    expect(await storeError(`UPDATE knowledge_repositories SET state = 'registered', unregistered_at = NULL WHERE id = $1`, [gone])).toBe('23514:REPOSITORY_UNREGISTERED');
    expect(await storeError('INSERT INTO knowledge_repository_attachments (repository_id, target_type, target_id, attached_by) VALUES ($1, $2, $3, $4)',
      [gone, 'group', G, ADMIN.accountId])).toBe('23514:REPOSITORY_UNREGISTERED');
    expect((await audits('knowledge.repository.unregister', gone)).map((r) => r.metadata.detached)).toEqual([1]);
  });

  it('U2: an Agent files an unregister; the registrant decides it', async () => {
    const repo = await registerOk(REGISTRANT, 'u2');
    const id = await fileOk(REG_AGENT, 'bearer', { targetType: UNREGISTER, targetId: repo, change: {} });
    expect([403, 404]).toContain((await decide(OWNER, id, 'approve')).status);
    expect((await decide(REGISTRANT, id, 'approve')).status).toBe(200);
    expect((await recordRow(repo)).state).toBe('unregistered');
  });

  it('U3: erase is filed by the registrant for an unregistered record and decided by an administrator; the approval records the order', async () => {
    expect((await file(READER, 'session', { targetType: ERASE, targetId: gone, change: {} })).ok).toBe(false);
    const id = await fileOk(REGISTRANT, 'session', { targetType: ERASE, targetId: gone, change: {} });
    expect([403, 404]).toContain((await decide(REGISTRANT, id, 'approve')).status);
    expect([403, 404]).toContain((await decide(OWNER, id, 'approve')).status);
    // B3 (as note erase, test 11): with the keyset unset the decide is refused and writes nothing; never an unsigned order.
    delete process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS;
    resetKnowledgeAssertionKeysetCache();
    try {
      const unsigned = await decide(OPERATOR, id, 'approve');
      expect([unsigned.status, unsigned.json?.code]).toEqual([503, 'KNOWLEDGE_ASSERTION_KEYSET_MISSING']);
    } finally {
      process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = ASSERTION_KEYS;
      resetKnowledgeAssertionKeysetCache();
    }
    const pending = await approvalRow(id);
    expect([pending.status, pending.applied_effect]).toEqual(['pending', null]);
    expect(await audits('knowledge.repository.erasure.order', gone)).toHaveLength(0);
    const approved = await decide(OPERATOR, id, 'approve');
    expect(approved.status).toBe(200);
    const row = await approvalRow(id);
    const order = row.applied_effect.order;
    const refSha256 = crypto.createHash('sha256').update(`repo:${gone}`).digest('hex');
    expect(Object.keys(order).sort()).toEqual(['exp', 'iat', 'jti', 'kid', 'refSha256', 'repositoryId', 'requestId', 'signedOrder', 'sourceId']);
    expect(order).toMatchObject({ requestId: id, sourceId: SOURCE.id, repositoryId: gone, refSha256, kid: 'rm-live' });
    const signed = String(order.signedOrder);
    // B3: signed for the deployment issuer the decide route derives (the note-erase source), never a placeholder.
    const claims = JSON.parse(Buffer.from(signed.split('.')[1], 'base64url').toString('utf8'));
    expect(claims).toMatchObject({ rid: id, src: SOURCE.id, aud: SOURCE.id, rsh: refSha256, jti: order.jti });
    expect(String(claims.iss)).not.toContain('relayhall.local');
    expect(String(claims.iss)).toMatch(/^https?:\/\//);
    // B2: the token lives in applied_effect only; no approval event and no audit row carries it.
    const events = (await pool.query('SELECT action, metadata FROM approval_events WHERE approval_id = $1', [id])).rows;
    expect(events.map((e: any) => e.action)).toEqual(expect.arrayContaining(['approval.requested', 'approval.approved']));
    expect(JSON.stringify(events)).not.toContain(signed);
    const audited = (await pool.query(
      `SELECT action, metadata FROM audit_events WHERE resource_id = $1 OR resource_id = $2 OR metadata->>'approvalId' = $1`, [id, gone])).rows;
    expect(audited.map((a: any) => a.action)).toEqual(expect.arrayContaining(['approval.approve', 'knowledge.repository.erasure.order']));
    expect(JSON.stringify(audited)).not.toContain(signed);
    expect((await audits('knowledge.repository.erasure.order', gone)).map((r) => r.metadata))
      .toEqual([expect.objectContaining({ approvalId: id, sourceId: SOURCE.id, repositoryId: gone, refSha256, kid: 'rm-live', jti: order.jti })]);
    // The core erases nothing: the record stays, unregistered.
    expect((await recordRow(gone)).state).toBe('unregistered');
  });
});

// ═════════════════════════════ (X) the exporter over stored rows ═════════════════════════════

describe('(X) the exporter\'s repository section over stored rows (design section 4.3)', () => {
  it('X1: per-record isolation: a malformed record is omitted with its status and an audit row; the snapshot is still valid and carries the rest', async () => {
    const good = await registerOk(REGISTRANT, 'x1-good');
    const id = await fileOk(REGISTRANT, 'session', { targetType: ATTACH, targetId: good, change: { group: G } });
    expect((await decide(GOWNER, id, 'approve')).status).toBe(200);
    const bad = await registerOk(REGISTRANT, 'x1-bad');
    const id2 = await fileOk(REGISTRANT, 'session', { targetType: ATTACH, targetId: bad, change: { group: G } });
    expect((await decide(GOWNER, id2, 'approve')).status).toBe(200);
    // A row the API never writes (the store admits any 1-2000 characters): the element validator refuses it.
    await pool.query(`ALTER TABLE knowledge_repositories DISABLE TRIGGER knowledge_repositories_immutable`);
    try {
      await pool.query(`UPDATE knowledge_repositories SET url = 'not a git url' WHERE id = $1`, [bad]);
    } finally {
      await pool.query(`ALTER TABLE knowledge_repositories ENABLE TRIGGER knowledge_repositories_immutable`);
    }
    const config = validateLifecycleConfig({
      enabled: true, sourceId: SOURCE.id, sourceConfigVersion: 'rm1-v1', expectedServiceRevision: SOURCE.revision, issuer: 'relayhall-core',
      actorRef: 'rm1-drill', accountIds: [READER.accountId, GOWNER.accountId, OUTSIDER.accountId], projectIds: [], projectGrants: [], personalConsents: [],
      keyRef: 'file:/nonexistent/key', kid: 'rm1', outputPath: '/nonexistent/snapshot', generationPath: '/nonexistent/generation',
    });
    const client = await pool.connect();
    try {
      const prepared = await prepareLifecycleGeneration(client, config, 1, Math.floor(Date.now() / 1000));
      const payload = prepared.payload;
      expect(() => parseLifecycleJson(JSON.stringify(payload))).not.toThrow();
      const ids = (payload.repositories ?? []).map((r: any) => r.id);
      expect(ids).toContain(good);
      expect(ids).not.toContain(bad);
      for (const element of payload.repositories) expect(validateRepositoryElement(element)).toBeNull();
      const element = payload.repositories.find((r: any) => r.id === good);
      expect(element.grants).toEqual([{ subject_type: 'group', subject_id: G, operation: 'read', consent_ref: `attachment:${(await attachmentsOf(good))[0].id}` }]);
      // The project attachment of C2 ships OUTSIDER (the compartment's read grantee), even though P is not selected (R15).
      const projectElements = payload.repositories.filter((r: any) => r.grants.some((g: any) => g.subject_type === 'user'));
      expect(projectElements.length).toBeGreaterThan(0);
      // CodeMap v2 RM-1b (design v2 section 4.2, B5): an explicit Project attachment ships that Project's read-bearing
      // Accounts with 197 parity: P's compartment read grantee (OUTSIDER) and, for a Group-owned Project (A6, A8),
      // the members of the owning Group G; filtered to the exported Accounts.
      const exportedUsers = new Set([READER.accountId, GOWNER.accountId, OUTSIDER.accountId]);
      const membersOfG = new Set<string>((await pool.query('SELECT account_principal_id FROM group_members WHERE group_id = $1', [G])).rows
        .map((row: any) => String(row.account_principal_id)));
      for (const element of projectElements) {
        const projects = (await pool.query(
          `SELECT p.id, p.owner_principal_id FROM knowledge_repository_attachments a JOIN projects p ON p.id = a.target_id
            WHERE a.repository_id = $1 AND a.target_type = 'project'`, [element.id])).rows;
        const expected = new Set<string>();
        if (projects.some((p: any) => String(p.id) === P)) expected.add(OUTSIDER.accountId);
        if (projects.some((p: any) => String(p.owner_principal_id) === G)) for (const m of membersOfG) if (exportedUsers.has(m)) expected.add(m);
        const users = element.grants.filter((g: any) => g.subject_type === 'user').map((g: any) => g.subject_id).sort();
        expect({ id: element.id, users }).toEqual({ id: element.id, users: [...expected].sort() });
      }
      expect(projectElements.some((r: any) => r.grants.some((g: any) => g.subject_id === OUTSIDER.accountId))).toBe(true);
      // An unregistered record is not in the snapshot at all.
      const unregistered = (await pool.query(`SELECT id FROM knowledge_repositories WHERE service_id = $1 AND state = 'unregistered'`, [SOURCE.id]))
        .rows.map((row: any) => String(row.id));
      expect(unregistered.length).toBeGreaterThan(0);
      for (const id of unregistered) expect(ids).not.toContain(id);
      expect(prepared.repositoryStatuses.get(bad)).toBe('omitted:invalid_field');
      await commitLifecycleGeneration(client, config, 1, prepared);
    } finally {
      client.release();
    }
    expect([(await recordRow(good)).export_status, (await recordRow(bad)).export_status]).toEqual(['exported', 'omitted:invalid_field']);
    expect((await audits('knowledge.repository.export', bad)).map((r) => r.metadata.exportStatus)).toEqual(['omitted:invalid_field']);
    // The registrant reads the status; a reader does not.
    expect((await call(REGISTRANT, 'GET', `/knowledge-repositories/${bad}`)).json.repository.exportStatus).toBe('omitted:invalid_field');
    expect((await call(READER, 'GET', `/knowledge-repositories/${good}`)).json.repository.exportStatus).toBeUndefined();
  });
});

// ═════════════════════════════ (M) migration 178 ═════════════════════════════

function vocabularyOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const start = text.indexOf('ADD CONSTRAINT approvals_target_type_check');
  return [...text.slice(start, text.indexOf('));', start)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
}

describe('(M) migration 178', () => {
  it('M1: re-applies twice over every row this suite wrote, in a rolled-back transaction, and changes nothing', async () => {
    const before = await pool.query('SELECT count(*)::int AS n FROM knowledge_repositories');
    await replayInRolledBackTransaction(pool, 'the replay of migration 178', async (client) => {
      const sql = fs.readFileSync(FILE_178, 'utf8');
      // KA-3: a knowledge.source_configuration row, which only 179 admits, is set aside inside this rolled-back transaction.
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_178));
      await client.query(sql);
      await client.query(sql);
    });
    expect((await pool.query('SELECT count(*)::int AS n FROM knowledge_repositories')).rows[0].n).toBe(before.rows[0].n);
  });

  it("M2: 178's CHECK is 176's in order plus the three repository targets, and the live CHECK matches CHANGE_TARGET_TYPES through 234", async () => {
    expect(vocabularyOf(FILE_178)).toEqual([...vocabularyOf(FILE_176), ATTACH, UNREGISTER, ERASE]);
    const def = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approvals_target_type_check' AND conrelid = 'approvals'::regclass`)).rows[0].def);
    expect([...def.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1])).toEqual([...CHANGE_TARGET_TYPES]);
    expect(vocabularyOf(FILE_198)).toEqual([...vocabularyOf(FILE_190), 'connector.object_cap']);
    // CodeMap v2 RM-1b (migration 202): 200's vocabulary with knowledge.repository_rebuild appended is the live one.
    expect([...def.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1])).toEqual(vocabularyOf(FILE_234));
    expect(vocabularyOf(FILE_228)).toEqual([...vocabularyOf(FILE_219), 'task.execution_settings']);
    expect(vocabularyOf(FILE_232)).toEqual([...vocabularyOf(FILE_228), 'principal.quota']);
    expect(vocabularyOf(FILE_234)).toEqual([...vocabularyOf(FILE_232), 'connector.invoker_disclosure']);
    expect(vocabularyOf(FILE_219)).toEqual([...vocabularyOf(FILE_216), 'task.connector_selection', 'service.selectability_share']);
    expect(vocabularyOf(FILE_216)).toEqual([...vocabularyOf(FILE_207), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(FILE_202)).toEqual([...vocabularyOf(FILE_200), 'knowledge.repository_rebuild', 'gateway.broker_audience', 'gateway.watchdog_override']);
    // Migration 202 itself, by name: 200's vocabulary with exactly knowledge.repository_rebuild appended (the
    // knowledge-repository drill mutates this file; FILE_202 now names 215, the newest restatement).
    expect(vocabularyOf(FILE_202_STORE)).toEqual([...vocabularyOf(FILE_200), 'knowledge.repository_rebuild']);
    // F8 (migration 200): 198's vocabulary with the four gateway/identity change targets appended.
    expect(vocabularyOf(FILE_200)).toEqual([
      ...vocabularyOf(FILE_198),
      'gateway.installation_bind',
      'gateway.venue_override',
      'gateway.venue_bind',
      'identity.platform_link_revoke',
    ]);
    // DD-7 (migration 190): 189's vocabulary with exactly one type appended.
    expect(vocabularyOf(FILE_190)).toEqual([...vocabularyOf(FILE_189), 'knowledge.document_erase']);
    // Note erase design v1.4 (migration 189): 187's vocabulary with exactly one type appended.
    expect(vocabularyOf(FILE_189)).toEqual([...vocabularyOf(FILE_187), 'knowledge.note_erase']);
    expect(vocabularyOf(FILE_187)).toEqual([...vocabularyOf(FILE_186),
      'identity.terminate', 'skill.lifecycle',
      'personality.rows', 'identity_provider.policy']);
    expect(vocabularyOf(FILE_186)).toEqual([...vocabularyOf(FILE_185),
      'task.stream_redact', 'task.native_quarantine',
      'project.create_group_owned', 'group.home_pointer']);
    expect(vocabularyOf(FILE_185)).toEqual([...vocabularyOf(FILE_184),
      'appearance.change', 'webhook.change', 'litellm.change',
      'notification.endpoint', 'directory_group.reference', 'profile.definition']);
    expect(vocabularyOf(FILE_184)).toEqual([...vocabularyOf(FILE_183),
      'identity.home_group', 'identity.main_appointment', 'connector.register', 'connector.hold_enrolment', 'connector.hold']);
    expect(vocabularyOf(FILE_183)).toEqual([...vocabularyOf(FILE_182),
      'skill.owner', 'knowledge.forge_declaration']);
    expect(vocabularyOf(FILE_182)).toEqual([...vocabularyOf(FILE_180),
      'task.archive', 'task.delete', 'phase.delete', 'report.delete', 'task.owner_completion']);
    expect(vocabularyOf(FILE_180)).toEqual([...vocabularyOf(FILE_179),
      'service.lifecycle', 'knowledge.source_retire', 'knowledge.repository_register',
      'knowledge.repository_update', 'knowledge.repository_detach', 'blueprint.lifecycle']);
    expect(vocabularyOf(FILE_179)).toEqual([...vocabularyOf(FILE_178), 'knowledge.source_configuration']);
  });

  it("M3: the upgrade from 176's vocabulary applies over every row it admitted; the new types are refused before it and admitted after", async () => {
    const probe = async (client: any, targetType: string): Promise<string | null> => {
      await client.query('SAVEPOINT probe');
      try {
        await client.query(
          `INSERT INTO approvals (kind, status, requester_principal_id, session_evidence, requested_scopes, pending_expires_at,
             target_type, target_id, change_spec, reason)
           VALUES ('change', 'pending', $1, '{}'::jsonb, '[]'::jsonb, NOW() + INTERVAL '1 day', $2, 'probe', '{}'::jsonb, $3)`,
          [REGISTRANT.principalId, targetType, REASON]);
        await client.query('SET CONSTRAINTS ALL DEFERRED');
        return null;
      } catch (e: any) {
        return String(e?.code);
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT probe');
      }
    };
    await replayInRolledBackTransaction(pool, 'the upgrade from 176 to 178', async (client) => {
      const setAside = await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_176));
      // Not vacuous: this suite filed rows of every repository type.
      expect(setAside.map((entry) => entry.constraint)).toEqual(['approvals_target_type_check']);
      await client.query(fs.readFileSync(FILE_176, 'utf8'));
      for (const type of [ATTACH, UNREGISTER, ERASE]) expect(await probe(client, type)).toBe('23514');
      await client.query(fs.readFileSync(FILE_178, 'utf8'));
      for (const type of [ATTACH, UNREGISTER, ERASE]) expect(await probe(client, type)).toBeNull();
      expect(await probe(client, 'knowledge.repository_refresh')).toBe('23514');
    });
  });
});

// ═════════════════════════════ (CM) CodeMap v2, slice RM-1b ═════════════════════════════
// CodeMap design v2 (owner ruling E961(b)) sections 2.4, 3.1, 4.1-4.3 and 6.3: the core mutants of RM-1b, each by
// name (scripts/knowledge-repository-mutations.py withdraws each guard and expects exactly these tests red).

describe('(CM) CodeMap v2 RM-1b: binding, ceilings, branch policy, 197 parity, discovery, rebuild (design v2 sections 2.4, 3.1, 4.1-4.3)', () => {
  const declareCredential = async (name: string, body: Record<string, unknown>): Promise<string> => {
    const made = await call(OPERATOR, 'POST', '/knowledge-repositories/forge-credentials', {
      name, host: HOST_PRIVATE, usableBy: [UG], ...body, stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.credential.declare', name),
    });
    expect({ name, status: made.status, code: made.json?.code }).toEqual({ name, status: 201, code: undefined });
    return String(made.json.forgeCredential.id);
  };
  const bound = (extra: Record<string, unknown> = {}) => ({ ownerPrincipalId: REGISTRANT.accountId, projectId: P_REG, groupIds: [G_REG], ...extra });
  /** storeError with migration 202's FILE re-applied (its trigger bodies are the ones probed). */
  const storeError202 = async (sql: string, params: unknown[]): Promise<string | null> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_202_STORE));
      await client.query(fs.readFileSync(FILE_202_STORE, 'utf8'));
      try { await client.query(sql, params); return null; } catch (e: any) { return `${e.code}:${String(e.message).split(':')[0]}`; }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  };
  let CRED_EMPTY: string;
  let CRED_ORG_PREFIX: string;
  let ORG_CONNECTOR_ID: string;

  beforeAll(async () => {
    await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local') ON CONFLICT DO NOTHING`, [UG, OPERATOR.accountId]);
    CRED_EMPTY = `forge/cm-empty-${tag()}`;
    await declareCredential(CRED_EMPTY, { allowedUrlPrefixes: [`https://${PRIVATE_HOST}/team/`], audienceCeiling: { groups: [], projects: [] } });
    CRED_ORG_PREFIX = `forge/cm-org-${tag()}`;
    await declareCredential(CRED_ORG_PREFIX, { allowedUrlPrefixes: [`https://${PRIVATE_HOST}/org`], audienceCeiling: { groups: [G], projects: [] } });
  });

  it("CM-M1: an empty '{}' audience ceiling is deny-all: the service refuses the registration by name before the store", async () => {
    const before = Number((await pool.query('SELECT count(*)::int AS n FROM knowledge_repositories')).rows[0].n);
    const refused = await register(OPERATOR, { displayName: 'CM empty ceiling', url: `https://${PRIVATE_HOST}/team/cm-${tag()}.git`, credentialRef: CRED_EMPTY,
      ...bound({ groupIds: [G] }) });
    expect({ status: refused.status, code: refused.json?.code, field: refused.json?.field }).toEqual({ status: 422, code: 'REPOSITORY_CEILING', field: 'groupIds' });
    expect(String(refused.json?.message)).toContain('The Group lies outside the audience ceiling of');
    expect(Number((await pool.query('SELECT count(*)::int AS n FROM knowledge_repositories')).rows[0].n)).toBe(before);
    // The store is the backstop: an attachment of a record naming the empty-ceiling credential is refused there too.
    const legacy = await registerOk(REGISTRANT, 'cm-m1', { url: `https://${PRIVATE_HOST}/team/cm-m1-${tag()}.git`, credentialRef: CRED_EMPTY });
    expect(await storeError('INSERT INTO knowledge_repository_attachments (repository_id, target_type, target_id, attached_by) VALUES ($1, $2, $3, $4)',
      [legacy, 'group', G, ADMIN.accountId])).toBe('23514:REPOSITORY_CEILING');
  });

  it('CM-M2: allowedUrlPrefixes match on a path-segment boundary: https://forge/org never admits https://forge/org-evil/repo.git', async () => {
    const evil = await register(OPERATOR, { displayName: 'CM org-evil', url: `https://${PRIVATE_HOST}/org-evil/repo.git`, credentialRef: CRED_ORG_PREFIX,
      ...bound({ groupIds: [G] }) });
    expect({ status: evil.status, code: evil.json?.code }).toEqual({ status: 422, code: 'REPOSITORY_CREDENTIAL_SCOPE' });
    const inside = await register(OPERATOR, { displayName: 'CM org', url: `https://${PRIVATE_HOST}/org/repo-${tag()}.git`, credentialRef: CRED_ORG_PREFIX,
      ...bound({ groupIds: [G] }) });
    expect({ status: inside.status, code: inside.json?.code }).toEqual({ status: 201, code: undefined });
    // A prefix the boundary would refuse is refused at declaration.
    const traversal = await call(OPERATOR, 'POST', '/knowledge-repositories/forge-credentials', {
      name: `forge/cm-bad-${tag()}`, host: HOST_PRIVATE, allowedUrlPrefixes: [`https://${PRIVATE_HOST}/org/..`], usableBy: [UG], audienceCeiling: { groups: [G], projects: [] },
      stepUpToken: 'unused',
    });
    expect({ status: traversal.status, code: traversal.json?.code }).toEqual({ status: 422, code: 'FORGE_CREDENTIAL_INVALID' });
  });

  it('CM-M3: release globs come from the closed allowlist only: release/../feature/* and users/* are refused at registration and at update', async () => {
    for (const glob of ['release/../feature/*', 'users/*', '*', 'feature/*']) {
      const refused = await register(REGISTRANT, { displayName: 'CM glob', url: `https://${PUBLIC_HOST}/team/cm-glob-${tag()}.git`, releaseGlobs: [glob], ...bound() });
      expect({ glob, status: refused.status, code: refused.json?.code }).toEqual({ glob, status: 422, code: 'UNBOUNDED_BRANCH_GLOB_FORBIDDEN' });
    }
    const made = await register(REGISTRANT, { displayName: 'CM glob ok', url: `https://${PUBLIC_HOST}/team/cm-glob-ok-${tag()}.git`,
      releaseGlobs: ['release/*', 'v2.x/*'], extraBranches: ['develop'], maxTrackedBranches: 3, ...bound() });
    expect({ status: made.status, code: made.json?.code }).toEqual({ status: 201, code: undefined });
    const id = String(made.json.repository.id);
    const update = await call(REGISTRANT, 'PATCH', `/knowledge-repositories/${id}`, { releaseGlobs: ['users/*'] });
    expect({ status: update.status, code: update.json?.code }).toEqual({ status: 422, code: 'UNBOUNDED_BRANCH_GLOB_FORBIDDEN' });
    const escalate = await call(REGISTRANT, 'PATCH', `/knowledge-repositories/${id}`, { maxTrackedBranches: 4 });
    expect({ status: escalate.status, code: escalate.json?.code }).toEqual({ status: 403, code: 'FORBIDDEN_CAP_ESCALATION' });
    // The policy stays governable once attached (section 4.1 item 3); the mode and the branch do not.
    const governed = await call(REGISTRANT, 'PATCH', `/knowledge-repositories/${id}`, { releaseGlobs: ['hotfix/*'], extraBranches: [] });
    expect([governed.status, governed.json?.repository?.releaseGlobs]).toEqual([200, ['hotfix/*']]);
    const pinned = await call(REGISTRANT, 'PATCH', `/knowledge-repositories/${id}`, { branchMode: 'pinned', branch: 'main' });
    expect({ status: pinned.status, code: pinned.json?.code }).toEqual({ status: 422, code: 'REPOSITORY_LOCKED' });
  });

  it("CM-M4: a record's project_id grants no read: a Project user outside the bound Group answers 404 until an explicit Project attachment, then reads with 197 parity", async () => {
    const made = await register(REGISTRANT, { displayName: 'CM parity', url: `https://${PUBLIC_HOST}/team/cm-parity-${tag()}.git`, ...bound() });
    expect(made.status).toBe(201);
    const id = String(made.json.repository.id);
    const projectUser = await person('cm-project-user', 'user');
    await pool.query(
      `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role) VALUES ('project', $1, 'account', $2, 'user')`,
      [P_REG, projectUser.accountId]);
    const unknown = await call(projectUser, 'GET', `/knowledge-repositories/${crypto.randomUUID()}`);
    const hidden = await call(projectUser, 'GET', `/knowledge-repositories/${id}`);
    expect([hidden.status, hidden.text]).toEqual([unknown.status, unknown.text]);
    expect((await call(projectUser, 'GET', '/knowledge-repositories')).json.repositories.map((r: any) => r.id)).not.toContain(id);
    const codeMapHidden = await call(projectUser, 'GET', `/code-map/repos/${id}/status`);
    expect({ status: codeMapHidden.status, code: codeMapHidden.json?.code }).toEqual({ status: 404, code: 'REPOSITORY_NOT_FOUND' });
    let rows = await readRepositoryExportRows(pool, SOURCE.id);
    expect(rows.projectGrants.some((g: any) => g.project_id === P_REG && g.subject_id === projectUser.accountId)).toBe(false);
    // An EXPLICIT Project attachment (REGISTRANT holds both authorities) expands to the Project's 197 readers.
    const attached = await call(REGISTRANT, 'POST', `/knowledge-repositories/${id}/attachments`, { project: P_REG, stepUpToken: await stepUp(REGISTRANT, 'knowledge.repository.attach', id) });
    expect(attached.status).toBe(201);
    expect((await call(projectUser, 'GET', `/knowledge-repositories/${id}`)).status).toBe(200);
    rows = await readRepositoryExportRows(pool, SOURCE.id);
    expect(rows.projectGrants.some((g: any) => g.project_id === P_REG && g.subject_type === 'user' && g.subject_id === projectUser.accountId)).toBe(true);
    // A readable record's CodeMap read is carried to the Guardian channel, which RM-5 builds.
    const codeMap = await call(projectUser, 'GET', `/code-map/repos/${id}/search?q=x`);
    expect({ status: codeMap.status, code: codeMap.json?.code, basis: codeMap.json?.truth_basis })
      .toEqual({ status: 503, code: 'CODEMAP_EXTENSION_NOT_ENABLED', basis: 'codemap_locator_only' });
  });

  it("CM-M4b: record authority opens the record, never the map: a 197 manager or admin on the record's own project_id and a named Owner answer the map read as an unknown id until an explicit Project attachment", async () => {
    const made = await register(REGISTRANT, { displayName: 'CM authority', url: `https://${PUBLIC_HOST}/team/cm-authority-${tag()}.git`, ...bound() });
    expect(made.status).toBe(201);
    const id = String(made.json.repository.id);
    const outsider = await person('cm-map-outsider', 'user');
    // Record authority opens the RECORD, never the map (section 4.2, I-6): a 197
    // manager or admin on the record's own project_id, and an Owner the
    // registrant names with no Group and no role, read the record but their
    // map read answers exactly as an unknown id. (Export grants are per Project:
    // the export half of the project_id rule is CM-M4's, measured on its own Project.)
    const stranger = await person('cm-named-owner', 'user');
    const owned = await register(REGISTRANT, { displayName: 'CM named owner', url: `https://${PUBLIC_HOST}/team/cm-owner-${tag()}.git`, ...bound({ ownerPrincipalId: stranger.accountId }) });
    expect(owned.status).toBe(201);
    const ownedId = String(owned.json.repository.id);
    const authorities: Array<[string, Caller, string]> = [['named owner', stranger, ownedId]];
    for (const role of ['manager', 'admin']) {
      const holder = await person(`cm-project-${role}`, 'user');
      await pool.query(
        `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role) VALUES ('project', $1, 'account', $2, $3)`,
        [P_REG, holder.accountId, role]);
      authorities.push([role, holder, id]);
    }
    const unknownMap = await call(outsider, 'GET', `/code-map/repos/${crypto.randomUUID()}/status`);
    const seen: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const [label, who, repo] of authorities) {
      const map = await call(who, 'GET', `/code-map/repos/${repo}/search?q=x`);
      seen[label] = {
        record: (await call(who, 'GET', `/knowledge-repositories/${repo}`)).status,
        map: [map.status, map.text],
      };
      expected[label] = { record: 200, map: [unknownMap.status, unknownMap.text] };
    }
    expect(seen).toEqual(expected);
    expect(unknownMap.status).toBe(404);
    // An EXPLICIT Project attachment opens the map to the 197 manager and admin (parity); the named Owner still reads no map.
    const attached = await call(REGISTRANT, 'POST', `/knowledge-repositories/${id}/attachments`, { project: P_REG, stepUpToken: await stepUp(REGISTRANT, 'knowledge.repository.attach', id) });
    expect(attached.status).toBe(201);
    const after: Record<string, number> = {};
    for (const [label, who, repo] of authorities) after[label] = (await call(who, 'GET', `/code-map/repos/${repo}/status`)).status;
    expect(after).toEqual({ 'named owner': 404, manager: 503, admin: 503 });
  });

  it('CM-M5: a Steward of Group A (record authority) cannot self-approve attaching Group B; the owner of Group B decides', async () => {
    const made = await register(OPERATOR, { displayName: 'CM steward', url: `https://${PUBLIC_HOST}/team/cm-steward-${tag()}.git`, ...bound({ groupIds: [G] }) });
    expect(made.status).toBe(201);
    const id = String(made.json.repository.id);
    // GOWNER holds a live owner row in G (attached): the record authority, and no row in G_REG.
    const direct = await call(GOWNER, 'POST', `/knowledge-repositories/${id}/attachments`, { group: G_REG, stepUpToken: await stepUp(GOWNER, 'knowledge.repository.attach', id) });
    expect({ status: direct.status, code: direct.json?.code }).toEqual({ status: 403, code: 'REPOSITORY_ATTACH_NEEDS_BOTH_AUTHORITIES' });
    const filed = await fileOk(GOWNER, 'session', { targetType: ATTACH, targetId: id, change: { group: G_REG } });
    const self = await decide(GOWNER, filed, 'approve');
    expect(self.status).toBe(403);
    expect(['APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR', 'SELF_DECISION_REFUSED']).toContain(self.json?.code);
    expect((await attachmentsOf(id)).map((a) => String(a.target_id))).toEqual([G]);
    expect((await decide(REGISTRANT, filed, 'approve')).status).toBe(200);
    expect((await attachmentsOf(id)).map((a) => String(a.target_id)).sort()).toEqual([G, G_REG].sort());
  });

  it("CM-M6: an org connector's discovery is usableBy-gated: an Account outside it is refused 403 and audited; a usable one reaches the extension wire", async () => {
    const hostChange = await call(OPERATOR, 'PATCH', `/knowledge-repositories/forge-hosts/${HOST_PRIVATE}`, {
      providerType: 'gitea', apiBaseUrl: `https://${PRIVATE_HOST}/api/v1`, stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.host.change', HOST_PRIVATE),
    });
    expect([hostChange.status, hostChange.json?.forgeHost?.providerType]).toEqual([200, 'gitea']);
    const name = `forge/cm-orgconn-${tag()}`;
    ORG_CONNECTOR_ID = await declareCredential(name, {
      allowedUrlPrefixes: [`https://${PRIVATE_HOST}/team/`], audienceCeiling: { groups: [G], projects: [] }, credentialScope: 'org', orgName: 'team', providerType: 'gitea',
    });
    const outsider = await call(OUTSIDER, 'POST', `/knowledge-repositories/forge-credentials/${ORG_CONNECTOR_ID}/discover`, {});
    expect({ status: outsider.status, code: outsider.json?.code }).toEqual({ status: 403, code: 'FORGE_DISCOVER_NOT_USABLE' });
    expect((await audits('knowledge.forge.credential.discover', ORG_CONNECTOR_ID, 'denied')).map((r) => r.metadata.refusal)).toContain('FORGE_DISCOVER_NOT_USABLE');
    const usable = await call(REGISTRANT, 'POST', `/knowledge-repositories/forge-credentials/${ORG_CONNECTOR_ID}/discover`, {});
    expect({ status: usable.status, code: usable.json?.code }).toEqual({ status: 503, code: 'CODEMAP_EXTENSION_NOT_ENABLED' });
    const repoScoped = await call(REGISTRANT, 'POST', `/knowledge-repositories/forge-credentials/${CREDENTIAL_ID}/discover`, {});
    expect({ status: repoScoped.status, code: repoScoped.json?.code }).toEqual({ status: 422, code: 'FORGE_DISCOVER_REQUIRES_ORG_CREDENTIAL' });
  });

  it("CM-M7: Rebuild now consumes a step-up bound to ('knowledge.repository.rebuild', id): a token replayed inside another CLI hand-off, for another action, or spent is refused 403 and nothing is queued", async () => {
    const made = await register(REGISTRANT, { displayName: 'CM rebuild', url: `https://${PUBLIC_HOST}/team/cm-rebuild-${tag()}.git`, ...bound() });
    expect(made.status).toBe(201);
    const id = String(made.json.repository.id);
    const actor = {
      principalId: REGISTRANT.principalId, accountId: REGISTRANT.accountId, scopes: scopesForRole('user'), loginSession: true, administratorSession: false,
      authorization: { authenticated: true, principalId: REGISTRANT.principalId, scopes: scopesForRole('user') } as any,
      audit: { handle: 'cm-rebuild', principalId: REGISTRANT.principalId, authMethod: 'session' as const },
    };
    const dashboardToken = await stepUp(REGISTRANT, 'knowledge.repository.rebuild', id);
    let replayed: any = null;
    try {
      await runInCliHandoff({ handoffId: crypto.randomUUID(), requestedByPrincipalId: REGISTRANT.principalId },
        () => knowledgeRepositoryService.rebuildDirect(actor as any, id, { stepUpToken: dashboardToken }));
    } catch (e: any) { replayed = { status: e?.status, code: e?.code }; }
    expect(replayed).toEqual({ status: 403, code: 'STEP_UP_REQUIRED' });
    expect(await audits('knowledge.repository.rebuild', id)).toHaveLength(0);
    const bare = await call(REGISTRANT, 'POST', `/knowledge-repositories/${id}/rebuild`, {});
    expect({ status: bare.status, code: bare.json?.code }).toEqual({ status: 403, code: 'STEP_UP_REQUIRED' });
    const otherAction = await call(REGISTRANT, 'POST', `/knowledge-repositories/${id}/rebuild`, { stepUpToken: await stepUp(REGISTRANT, 'knowledge.repository.attach', id) });
    expect({ status: otherAction.status, code: otherAction.json?.code }).toEqual({ status: 403, code: 'STEP_UP_REQUIRED' });
    const bearer = await call(REG_AGENT, 'POST', `/knowledge-repositories/${id}/rebuild`, { stepUpToken: 'x' });
    expect({ status: bearer.status, code: bearer.json?.code }).toEqual({ status: 403, code: 'REPOSITORY_REBUILD_REQUIRES_SESSION' });
    expect((await call(READER, 'POST', `/knowledge-repositories/${id}/rebuild`, {})).status).toBe(404);
    // The dashboard token, outside any hand-off, is the one that works; it queues the rebuild once.
    const done = await call(REGISTRANT, 'POST', `/knowledge-repositories/${id}/rebuild`, { stepUpToken: dashboardToken });
    expect([done.status, done.json?.rebuild?.syncState]).toEqual([202, 'pending']);
    expect(await audits('knowledge.repository.rebuild', id)).toHaveLength(1);
    const queued = await call(REGISTRANT, 'POST', `/knowledge-repositories/${id}/rebuild`, { stepUpToken: await stepUp(REGISTRANT, 'knowledge.repository.rebuild', id) });
    expect({ status: queued.status, code: queued.json?.code }).toEqual({ status: 409, code: 'REBUILD_ALREADY_QUEUED' });
    // The CodeMap service reports the rebuild done; the spent token stays spent.
    await pool.query(`UPDATE knowledge_repository_sync_state SET sync_state = 'ready', last_rebuild_at = now() + interval '1 second' WHERE repository_id = $1`, [id]);
    const spent = await call(REGISTRANT, 'POST', `/knowledge-repositories/${id}/rebuild`, { stepUpToken: dashboardToken });
    expect({ status: spent.status, code: spent.json?.code }).toEqual({ status: 403, code: 'STEP_UP_REQUIRED' });
  });

  it('CM-M7b: an Agent files knowledge.repository_rebuild; its own Account never decides it; an administrator does, with the daily ceiling', async () => {
    const made = await register(REGISTRANT, { displayName: 'CM rebuild request', url: `https://${PUBLIC_HOST}/team/cm-rebuild-req-${tag()}.git`, ...bound() });
    const id = String(made.json.repository.id);
    const filed = await fileOk(REG_AGENT, 'bearer', { targetType: 'knowledge.repository_rebuild', targetId: id, change: {} });
    const self = await decide(REGISTRANT, filed, 'approve');
    expect([403, 404]).toContain(self.status);
    const approved = await decide(OPERATOR, filed, 'approve');
    expect({ status: approved.status, code: approved.json?.code }).toEqual({ status: 200, code: undefined });
    expect((await approvalRow(filed)).applied_effect.rebuild.syncState).toBe('pending');
    for (let i = 1; i < REBUILD_DAILY_LIMIT; i += 1) {
      await pool.query(`UPDATE knowledge_repository_sync_state SET sync_state = 'ready', last_rebuild_at = now() + interval '1 second' WHERE repository_id = $1`, [id]);
      const again = await call(REGISTRANT, 'POST', `/knowledge-repositories/${id}/rebuild`, { stepUpToken: await stepUp(REGISTRANT, 'knowledge.repository.rebuild', id) });
      expect({ i, status: again.status }).toEqual({ i, status: 202 });
    }
    await pool.query(`UPDATE knowledge_repository_sync_state SET sync_state = 'ready', last_rebuild_at = now() + interval '1 second' WHERE repository_id = $1`, [id]);
    const capped = await call(REGISTRANT, 'POST', `/knowledge-repositories/${id}/rebuild`, { stepUpToken: await stepUp(REGISTRANT, 'knowledge.repository.rebuild', id) });
    expect({ status: capped.status, code: capped.json?.code }).toEqual({ status: 429, code: 'REBUILD_DAILY_LIMIT_EXCEEDED' });
  });

  it('CM-M9 (RM-4 B1): with CodeMap OFF, on the real schema, all five map reads and org discovery answer 503 CODEMAP_EXTENSION_NOT_ENABLED and Rebuild now leaves no unhandled rejection', async () => {
    // SOURCE's current descriptor declares no relaybrain:codemap category: the extension is off for it.
    const made = await register(REGISTRANT, { displayName: 'CM off path', url: `https://${PUBLIC_HOST}/team/cm-off-${tag()}.git`, ...bound() });
    expect(made.status).toBe(201);
    const id = String(made.json.repository.id);
    const attached = await call(REGISTRANT, 'POST', `/knowledge-repositories/${id}/attachments`, { project: P_REG, stepUpToken: await stepUp(REGISTRANT, 'knowledge.repository.attach', id) });
    expect(attached.status).toBe(201);
    const manager = await person('cm-off-manager', 'user');
    await pool.query(
      `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role) VALUES ('project', $1, 'account', $2, 'manager')`,
      [P_REG, manager.accountId]);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    try {
      const routes: Record<string, string> = {
        status: 'status', search: 'search?q=x', neighborhood: `nodes/${crypto.randomUUID()}/neighborhood`,
        path: 'path?src=a&dst=b', file: 'file?path=README.md',
      };
      const answers: Record<string, unknown> = {};
      for (const [name, route] of Object.entries(routes)) {
        const read = await call(manager, 'GET', `/code-map/repos/${id}/${route}`);
        answers[name] = [read.status, read.json?.code];
      }
      const discover = await call(REGISTRANT, 'POST', `/knowledge-repositories/forge-credentials/${ORG_CONNECTOR_ID}/discover`, {});
      answers.discover = [discover.status, discover.json?.code];
      const off = [503, 'CODEMAP_EXTENSION_NOT_ENABLED'];
      expect(answers).toEqual({ status: off, search: off, neighborhood: off, path: off, file: off, discover: off });
      const rebuilt = await call(REGISTRANT, 'POST', `/knowledge-repositories/${id}/rebuild`, { stepUpToken: await stepUp(REGISTRANT, 'knowledge.repository.rebuild', id) });
      expect([rebuilt.status, rebuilt.json?.rebuild?.syncState]).toEqual([202, 'pending']);
      // The rebuild hint runs after the response: let it settle; no rejection may have escaped.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('CM-M8: the applied approvals_target_type_check admits every predecessor target and knowledge.repository_rebuild, and nothing else', async () => {
    const predecessor = vocabularyOf(FILE_200);
    expect(predecessor).toHaveLength(77);
    expect(vocabularyOf(FILE_202)).toEqual([...predecessor, 'knowledge.repository_rebuild', 'gateway.broker_audience', 'gateway.watchdog_override']);
    // Migration 202 itself, by name: 200's vocabulary with exactly knowledge.repository_rebuild appended (the
    // knowledge-repository drill mutates this file; FILE_202 now names 215, the newest restatement).
    expect(vocabularyOf(FILE_202_STORE)).toEqual([...predecessor, 'knowledge.repository_rebuild']);
    const probe = async (client: any, targetType: string): Promise<string | null> => {
      await client.query('SAVEPOINT probe');
      try {
        await client.query(
          `INSERT INTO approvals (kind, status, requester_principal_id, session_evidence, requested_scopes, pending_expires_at, target_type, target_id, change_spec, reason)
           VALUES ('change', 'pending', $1, '{}'::jsonb, '[]'::jsonb, NOW() + INTERVAL '1 day', $2, 'probe', '{}'::jsonb, $3)`,
          [REGISTRANT.principalId, targetType, REASON]);
        return null;
      } catch (e: any) {
        return String(e?.code);
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT probe');
      }
    };
    await replayInRolledBackTransaction(pool, 'the approvals vocabulary of 202', async (client) => {
      const refusedTypes: string[] = [];
      for (const type of vocabularyOf(FILE_202)) if (await probe(client, type) !== null) refusedTypes.push(type);
      expect(refusedTypes).toEqual([]);
      expect(await probe(client, 'knowledge.repository_refresh')).toBe('23514');
    });
  });

  it('CM-S1: the sync state is uniform for a reader and granular for an administrator (N3); the owner shape is enforced in the store', async () => {
    const made = await register(REGISTRANT, { displayName: 'CM sync', url: `https://${PUBLIC_HOST}/team/cm-sync-${tag()}.git`, ...bound() });
    const id = String(made.json.repository.id);
    await pool.query(`UPDATE knowledge_repository_sync_state SET sync_state = 'error', last_error_code = 'address_refused' WHERE repository_id = $1`, [id]);
    await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local') ON CONFLICT DO NOTHING`, [G_REG, READER.accountId]);
    const reader = (await call(READER, 'GET', `/knowledge-repositories/${id}`)).json.repository.sync;
    expect([reader.state, 'lastErrorCode' in reader]).toEqual(['unavailable', false]);
    // A record authority who is not an administrator (the registrant and Owner) sees the uniform state too.
    const authority = (await call(REGISTRANT, 'GET', `/knowledge-repositories/${id}`)).json.repository.sync;
    expect([authority.state, 'lastErrorCode' in authority]).toEqual(['unavailable', false]);
    const admin = (await call(OPERATOR, 'GET', `/knowledge-repositories/${id}`)).json.repository.sync;
    expect([admin.state, admin.lastErrorCode]).toEqual(['error', 'address_refused']);
    expect(await storeError202('UPDATE knowledge_repositories SET owner_principal_id = $2 WHERE id = $1', [id, G])).toBe('23514:REPOSITORY_OWNER_INVALID');
    expect(await storeError202('UPDATE knowledge_repositories SET project_id = $2 WHERE id = $1', [id, P])).toBe('23514:REPOSITORY_LOCKED');
  });

  it('CM-S2: registration standing needs the Project half too: a Steward of every bound Group without authority over the Project is refused on projectId', async () => {
    const steward = await person('cm-standing-steward', 'user');
    await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [G_REG, steward.accountId]);
    await pool.query(`INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, 'owner')`, [G_REG, steward.accountId]);
    const url = `https://${PUBLIC_HOST}/team/cm-standing-${tag()}.git`;
    const answered = await register(steward, { displayName: 'CM standing', url, ...bound({ ownerPrincipalId: steward.accountId }) });
    expect({ status: answered.status, code: answered.json?.code, field: answered.json?.field })
      .toEqual({ status: 403, code: 'REPOSITORY_REGISTRATION_STANDING', field: 'projectId' });
    expect((await pool.query('SELECT count(*)::int AS n FROM knowledge_repositories WHERE url = $1', [url])).rows[0].n).toBe(0);
  });

  it('CM-S3: a legacy-identity person is never the Owner (R2-N2): refused by the service', async () => {
    const legacy = await person('cm-legacy-owner', 'user');
    await pool.query('UPDATE principals SET legacy_identity = true WHERE id = $1', [legacy.accountId]);
    const url = `https://${PUBLIC_HOST}/team/cm-legacy-${tag()}.git`;
    const refused = await register(REGISTRANT, { displayName: 'CM legacy', url, ...bound({ ownerPrincipalId: legacy.accountId }) });
    // The service's own refusal names the field; the store backstop's mapped refusal does not.
    expect({ status: refused.status, code: refused.json?.code, field: refused.json?.field })
      .toEqual({ status: 422, code: 'REPOSITORY_OWNER_INVALID', field: 'ownerPrincipalId' });
    expect((await pool.query('SELECT count(*)::int AS n FROM knowledge_repositories WHERE url = $1', [url])).rows[0].n).toBe(0);
  });

  it('CM-S4: a legacy-identity person is never the Owner (R2-N2): refused by migration 202 in the store', async () => {
    const legacy = await person('cm-legacy-store-owner', 'user');
    await pool.query('UPDATE principals SET legacy_identity = true WHERE id = $1', [legacy.accountId]);
    const made = await register(REGISTRANT, { displayName: 'CM legacy store', url: `https://${PUBLIC_HOST}/team/cm-legacy-store-${tag()}.git`, ...bound() });
    expect(made.status).toBe(201);
    expect(await storeError202('UPDATE knowledge_repositories SET owner_principal_id = $2 WHERE id = $1', [String(made.json.repository.id), legacy.accountId]))
      .toBe('23514:REPOSITORY_OWNER_INVALID');
  });

  // ── W142 (owner ruling E995, N4 narrow): a Steward of an attached Group detaches ONLY that Group's own attachment.
  // The Owner, the registrant, a 197 admin/manager on the record's project_id, the attachment's own target authority
  // and an administrator keep their detach; the record read, update and unregister keep the full record authority.
  /** One fresh record per test: registered by OPERATOR (an administrator) for a named Owner, bound to P_REG, attached to G and G_REG. */
  const detachFixture = async (label: string): Promise<{ id: string; owner: Caller }> => {
    const owner = await person(`cm-detach-owner-${label}`, 'user');
    const made = await register(OPERATOR, { displayName: `CM detach ${label}`, url: `https://${PUBLIC_HOST}/team/cm-detach-${label}-${tag()}.git`,
      ...bound({ groupIds: [G, G_REG], ownerPrincipalId: owner.accountId }) });
    expect({ label, status: made.status, code: made.json?.code }).toEqual({ label, status: 201, code: undefined });
    const id = String(made.json?.repository?.id);
    const row = await recordRow(id);
    const holds = (who: Caller, group: string): Promise<boolean> => accountHoldsTargetAuthority(pool, who.accountId, { type: 'group', id: group });
    // The facts these tests stand on, asserted, never assumed: GOWNER stewards G and not G_REG, REGISTRANT stewards
    // G_REG, the named Owner stewards neither, and the registrant (OPERATOR) is not the Owner.
    expect({
      gownerG: await holds(GOWNER, G), gownerGReg: await holds(GOWNER, G_REG), registrantGReg: await holds(REGISTRANT, G_REG),
      ownerG: await holds(owner, G), ownerGReg: await holds(owner, G_REG),
      record: [String(row?.registrant), String(row?.owner_principal_id), String(row?.project_id)],
      attached: (await attachmentsOf(id)).map((a) => String(a.target_id)).sort(),
    }).toEqual({
      gownerG: true, gownerGReg: false, registrantGReg: true, ownerG: false, ownerGReg: false,
      record: [OPERATOR.accountId, owner.accountId, P_REG],
      attached: [G, G_REG].sort(),
    });
    return { id, owner };
  };
  const attOf = async (repo: string, group: string): Promise<string> => {
    const found = (await attachmentsOf(repo)).find((a) => String(a.target_id) === group);
    expect({ group, found: Boolean(found) }).toEqual({ group, found: true });
    return found ? String(found.id) : '';
  };
  const attachedTo = async (repo: string): Promise<string[]> => (await attachmentsOf(repo)).map((a) => String(a.target_id)).sort();
  const detachCall = (who: Caller, repo: string, attachmentId: string): Promise<Answer> =>
    call(who, 'DELETE', `/knowledge-repositories/${repo}/attachments/${attachmentId}`);
  const projectRoleHolder = async (role: 'admin' | 'manager' | 'user'): Promise<Caller> => {
    const holder = await person(`cm-detach-197-${role}`, 'user');
    await pool.query(
      `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role) VALUES ('project', $1, 'account', $2, $3)`,
      [P_REG, holder.accountId, role]);
    return holder;
  };

  it("CM-D1: a Steward of attached Group G detaches only G's own attachment: G_REG's is refused 403 by name (session and bearer) and audited as denied; update and the record read keep the full record authority (W142, E995)", async () => {
    const { id } = await detachFixture('d1');
    const other = await attOf(id, G_REG);
    const refused = await detachCall(GOWNER, id, other);
    expect({ status: refused.status, code: refused.json?.code, file: refused.json?.file })
      .toEqual({ status: 403, code: 'REPOSITORY_DETACH_NEEDS_AUTHORITY', file: undefined });
    // The authority check runs before the bearer check: GOWNER's Agent is refused by name and offered no change request.
    const gownerAgent = await agentOf('cm-d1-gowner-agent', GOWNER.accountId, ['knowledge-repositories:read', 'knowledge-repositories:write']);
    const viaBearer = await detachCall(gownerAgent, id, other);
    expect({ status: viaBearer.status, code: viaBearer.json?.code, file: viaBearer.json?.file })
      .toEqual({ status: 403, code: 'REPOSITORY_DETACH_NEEDS_AUTHORITY', file: undefined });
    expect(await attachedTo(id)).toEqual([G, G_REG].sort());
    expect((await audits('knowledge.repository.detach', id, 'denied')).map((r) => r.metadata?.refusal)).toContain('REPOSITORY_DETACH_NEEDS_AUTHORITY');
    expect(await audits('knowledge.repository.detach', id)).toHaveLength(0);
    // Design v2 section 4.2 is unchanged outside a detach: the Steward of an attached Group still updates and reads the full record.
    const renamed = await call(GOWNER, 'PATCH', `/knowledge-repositories/${id}`, { displayName: 'CM detach d1 renamed' });
    expect({ status: renamed.status, code: renamed.json?.code }).toEqual({ status: 200, code: undefined });
    const read = await call(GOWNER, 'GET', `/knowledge-repositories/${id}`);
    expect([read.status, 'exportStatus' in (read.json?.repository ?? {})]).toEqual([200, true]);
    // Its own Group's attachment: detached, audited once.
    const own = await detachCall(GOWNER, id, await attOf(id, G));
    expect({ status: own.status, code: own.json?.code, remaining: own.json?.remaining }).toEqual({ status: 200, code: undefined, remaining: 1 });
    expect(await attachedTo(id)).toEqual([G_REG]);
    expect((await audits('knowledge.repository.detach', id)).map((r) => [r.metadata.targetType, r.metadata.targetId])).toEqual([['group', G]]);
  });

  it("CM-D2: a Steward of attached Group G files no detach of G_REG's attachment (403 by name, nothing filed, denied audit); its own Group's detach is filed and audited (W142, E995)", async () => {
    const { id } = await detachFixture('d2');
    const filedFor = async (): Promise<number> => Number((await pool.query(
      'SELECT count(*)::int AS n FROM approvals WHERE target_type = $1 AND target_id = $2', [DETACH, id])).rows[0].n);
    const beforeDenied = (await pool.query(
      "SELECT id FROM audit_events WHERE action = 'approval.request' AND resource_id = $1 AND outcome = 'denied'",
      [GOWNER.principalId])).rows.map((r: any) => String(r.id));
    const refused = await file(GOWNER, 'session', { targetType: DETACH, targetId: id, change: { group: G_REG } });
    expect(refused.ok ? { filed: true } : { status: refused.status, code: refused.code })
      .toEqual({ status: 403, code: 'REPOSITORY_DETACH_NEEDS_AUTHORITY' });
    expect(await filedFor()).toBe(0);
    const deniedAudits = (await pool.query(
      "SELECT actor_principal_id, metadata FROM audit_events WHERE action = 'approval.request' AND resource_id = $1 AND outcome = 'denied' AND NOT (id = ANY($2::uuid[])) ORDER BY occurred_at, id",
      [GOWNER.principalId, beforeDenied])).rows;
    expect(deniedAudits.map((r: any) => [r.actor_principal_id, r.metadata?.refusal, r.metadata?.subject]))
      .toEqual([[GOWNER.principalId, 'REPOSITORY_DETACH_NEEDS_AUTHORITY', 'requester']]);
    const ownFiled = await fileOk(GOWNER, 'session', { targetType: DETACH, targetId: id, change: { group: G } });
    expect(await filedFor()).toBe(1);
    const requestAudits = await audits('approval.request', ownFiled, 'success');
    expect(requestAudits.map((r: any) => [r.actor_principal_id, r.metadata?.targetType, r.metadata?.targetId, r.metadata?.requested?.group]))
      .toEqual([[GOWNER.principalId, DETACH, id, G]]);
    expect(await attachedTo(id)).toEqual([G, G_REG].sort());
  });

  it("CM-D3: a Steward of attached Group G does not decide a detach of G_REG's attachment (403, still pending, denied audit); G_REG's own Steward does and both approval and detach audits record it (W142, E995)", async () => {
    const { id, owner } = await detachFixture('d3');
    const filed = await fileOk(owner, 'session', { targetType: DETACH, targetId: id, change: { group: G_REG } });
    expect((await audits('approval.request', filed, 'success')).map((r: any) => [r.actor_principal_id, r.metadata?.targetType, r.metadata?.targetId]))
      .toEqual([[owner.principalId, DETACH, id]]);
    const refused = await decide(GOWNER, filed, 'approve');
    expect({ status: refused.status, code: refused.json?.code }).toEqual({ status: 403, code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
    expect((await approvalRow(filed)).status).toBe('pending');
    expect((await audits('approval.decide', filed, 'denied')).map((r: any) => [r.actor_principal_id, r.metadata?.refusal]))
      .toEqual([[GOWNER.principalId, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']]);
    expect(await audits('approval.approve', filed, 'success')).toHaveLength(0);
    expect(await audits('knowledge.repository.detach', id, 'success')).toHaveLength(0);
    expect(await attachedTo(id)).toEqual([G, G_REG].sort());
    const decided = await decide(REGISTRANT, filed, 'approve');
    expect({ status: decided.status, code: decided.json?.code }).toEqual({ status: 200, code: undefined });
    expect((await audits('approval.approve', filed, 'success')).map((r: any) => [r.actor_principal_id, r.metadata?.targetType, r.metadata?.deciderStanding]))
      .toEqual([[REGISTRANT.principalId, DETACH, 'group-owner']]);
    expect((await audits('knowledge.repository.detach', id, 'success')).map((r: any) => [r.actor_principal_id, r.metadata?.targetType, r.metadata?.targetId, r.metadata?.approvalId]))
      .toEqual([[REGISTRANT.principalId, 'group', G_REG, filed]]);
    expect(await attachedTo(id)).toEqual([G]);
  });

  it("CM-D4: every other holder keeps its detach of the attachment that is not GOWNER's: G_REG's own Steward, the Owner, a 197 manager and admin on project_id, an administrator, root, and a registrant who is no administrator (W142, E995)", async () => {
    const holders: Array<[string, (owner: Caller) => Promise<Caller>]> = [
      ['the Steward of G_REG', async () => REGISTRANT],
      ['the Owner', async (owner) => owner],
      ['a 197 manager on project_id', async () => projectRoleHolder('manager')],
      ['a 197 admin on project_id', async () => projectRoleHolder('admin')],
      ['an administrator', async () => OPERATOR],
      ['root', async () => ADMIN],
    ];
    const seen: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const [index, [label, holder]] of holders.entries()) {
      const { id, owner } = await detachFixture(`d4-${index}`);
      const answered = await detachCall(await holder(owner), id, await attOf(id, G_REG));
      seen[label] = { status: answered.status, code: answered.json?.code, left: await attachedTo(id) };
      expected[label] = { status: 200, code: undefined, left: [G] };
    }
    // The registrant arm, apart from the administrator one: REGISTRANT registers for a named Owner, bound to G_REG; G is
    // attached by G's Steward; REGISTRANT (no Steward of G, not the Owner, no 197 role, no administrator) detaches G.
    const named = await person('cm-detach-owner-d4-registrant', 'user');
    const made = await register(REGISTRANT, { displayName: 'CM detach d4 registrant', url: `https://${PUBLIC_HOST}/team/cm-detach-d4-reg-${tag()}.git`,
      ...bound({ ownerPrincipalId: named.accountId }) });
    expect({ status: made.status, code: made.json?.code }).toEqual({ status: 201, code: undefined });
    const rid = String(made.json?.repository?.id);
    const attach = await fileOk(REGISTRANT, 'session', { targetType: ATTACH, targetId: rid, change: { group: G } });
    expect((await decide(GOWNER, attach, 'approve')).status).toBe(200);
    expect({
      attached: await attachedTo(rid), registrantG: await accountHoldsTargetAuthority(pool, REGISTRANT.accountId, { type: 'group', id: G }),
      owner: String((await recordRow(rid)).owner_principal_id),
    }).toEqual({ attached: [G, G_REG].sort(), registrantG: false, owner: named.accountId });
    const byRegistrant = await detachCall(REGISTRANT, rid, await attOf(rid, G));
    seen['a registrant who is no administrator'] = { status: byRegistrant.status, code: byRegistrant.json?.code, left: await attachedTo(rid) };
    expected['a registrant who is no administrator'] = { status: 200, code: undefined, left: [G_REG] };
    expect(seen).toEqual(expected);
  });

  it('CM-D5: the callers who never held a detach still do not: a Group member (403 by name), an outsider and a 197 user on project_id (404, exactly as an unknown id), a bearer (403 by name, no change request offered) (W142, E995)', async () => {
    const { id } = await detachFixture('d5');
    const other = await attOf(id, G_REG);
    const member = await detachCall(READER, id, other);
    expect({ status: member.status, code: member.json?.code }).toEqual({ status: 403, code: 'REPOSITORY_DETACH_NEEDS_AUTHORITY' });
    const unknown = await detachCall(OUTSIDER, crypto.randomUUID(), other);
    expect(unknown.status).toBe(404);
    const outsider = await detachCall(OUTSIDER, id, other);
    expect([outsider.status, outsider.text, outsider.headers]).toEqual([unknown.status, unknown.text, unknown.headers]);
    const projectUser = await projectRoleHolder('user');
    const unknownForUser = await detachCall(projectUser, crypto.randomUUID(), other);
    const hidden = await detachCall(projectUser, id, other);
    expect([hidden.status, hidden.text, hidden.headers]).toEqual([unknownForUser.status, unknownForUser.text, unknownForUser.headers]);
    expect(unknownForUser.status).toBe(404);
    // A bearer of a member who reads the record: refused by name before the bearer check, so no change request is offered.
    const memberAgent = await agentOf('cm-d5-reader-agent', READER.accountId, ['knowledge-repositories:read', 'knowledge-repositories:write']);
    const bearer = await detachCall(memberAgent, id, other);
    expect({ status: bearer.status, code: bearer.json?.code, file: bearer.json?.file })
      .toEqual({ status: 403, code: 'REPOSITORY_DETACH_NEEDS_AUTHORITY', file: undefined });
    expect(await attachedTo(id)).toEqual([G, G_REG].sort());
  });

  it("CM-D6: a Steward of attached Group G cannot detach an attached Project P: direct door and filing refuse 403 REPOSITORY_DETACH_NEEDS_AUTHORITY, decide refuses 403 APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR; P's own owner still detaches it (W142, E995)", async () => {
    const { id, owner } = await detachFixture('d6');
    const attachProj = await call(OPERATOR, 'POST', `/knowledge-repositories/${id}/attachments`, {
      project: P, stepUpToken: await stepUp(OPERATOR, 'knowledge.repository.attach', id),
    });
    expect({ status: attachProj.status, code: attachProj.json?.code }).toEqual({ status: 201, code: undefined });
    const projAtt = await attOf(id, P);
    expect(await accountHoldsTargetAuthority(pool, GOWNER.accountId, { type: 'project', id: P })).toBe(false);
    const direct = await detachCall(GOWNER, id, projAtt);
    expect({ status: direct.status, code: direct.json?.code, file: direct.json?.file })
      .toEqual({ status: 403, code: 'REPOSITORY_DETACH_NEEDS_AUTHORITY', file: undefined });
    const filedRefused = await file(GOWNER, 'session', { targetType: DETACH, targetId: id, change: { project: P } });
    expect(filedRefused.ok ? { filed: true } : { status: filedRefused.status, code: filedRefused.code })
      .toEqual({ status: 403, code: 'REPOSITORY_DETACH_NEEDS_AUTHORITY' });
    const filed = await fileOk(owner, 'session', { targetType: DETACH, targetId: id, change: { project: P } });
    const decideRefused = await decide(GOWNER, filed, 'approve');
    expect({ status: decideRefused.status, code: decideRefused.json?.code }).toEqual({ status: 403, code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
    expect((await approvalRow(filed)).status).toBe('pending');
    expect(await attachedTo(id)).toEqual([G, G_REG, P].sort());
    const decided = await decide(OWNER, filed, 'approve');
    expect({ status: decided.status, code: decided.json?.code }).toEqual({ status: 200, code: undefined });
    expect(await attachedTo(id)).toEqual([G, G_REG].sort());
  });

  it("CM-D7: self-decision lift for detach uses detachAuthoritiesOf: GOWNER files G_REG's detach while holding 197 manager on P_REG, loses that grant before self-deciding, and is refused 403 SELF_DECISION_REFUSED (never APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR or 200) (W142, E995)", async () => {
    const { id, owner } = await detachFixture('d7');
    await pool.query(
      "INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role) VALUES ('project', $1, 'account', $2, 'manager')",
      [P_REG, GOWNER.accountId]);
    try {
      expect(await accountHoldsDetachRecordAuthority(pool, GOWNER.accountId, { id })).toBe(true);
      const filed = await fileOk(GOWNER, 'session', { targetType: DETACH, targetId: id, change: { group: G_REG } });
      await pool.query(
        "DELETE FROM object_role_grants WHERE object_type = 'project' AND object_id = $1 AND subject_type = 'account' AND subject_id = $2",
        [P_REG, GOWNER.accountId]);
      expect({
        detachRecord: await accountHoldsDetachRecordAuthority(pool, GOWNER.accountId, { id }),
        fullRecord: await accountHoldsRecordAuthority(pool, GOWNER.accountId, { id }),
      }).toEqual({ detachRecord: false, fullRecord: true });
      const self = await decide(GOWNER, filed, 'approve');
      expect({ status: self.status, code: self.json?.code }).toEqual({ status: 403, code: 'SELF_DECISION_REFUSED' });
      expect((await approvalRow(filed)).status).toBe('pending');
      expect((await audits('approval.decide', filed, 'denied')).map((r: any) => [r.actor_principal_id, r.metadata?.refusal]))
        .toEqual([[GOWNER.principalId, 'SELF_DECISION_REFUSED']]);
      expect(await attachedTo(id)).toEqual([G, G_REG].sort());
      // Named Owner still decides it cleanly (and does not use target authority).
      const decided = await decide(owner, filed, 'approve');
      expect({ status: decided.status, code: decided.json?.code }).toEqual({ status: 200, code: undefined });
      expect(await attachedTo(id)).toEqual([G]);
    } finally {
      await pool.query(
        "DELETE FROM object_role_grants WHERE object_type = 'project' AND object_id = $1 AND subject_type = 'account' AND subject_id = $2",
        [P_REG, GOWNER.accountId]);
    }
  });
});