/**
 * KA-2 (the knowledge-source administration amendment, ratified by owner
 * ruling E612, sections 4.2-4.5 and 9 row KA-2): registering a knowledge
 * source and replacing a pinned source's endpoint certificate are PREPARED as
 * change requests on every plane and DECIDED by a person on /approvals with ONE
 * step-up and a fingerprint confirmation, over a REAL PostgreSQL, the
 * PRODUCTION routers, the real MCP ingress and the `relayhall` CLI as a
 * separate process.
 *
 *   (M) migration 176: replays cleanly; the CHECK is 158's with exactly the two
 *       types appended; the live vocabulary equals CHANGE_TARGET_TYPES; the
 *       upgrade from 158's vocabulary applies over every row 158 admitted.
 *   (F) filing: MCP, REST (a Connector and an Agent), the CLI and the session
 *       door file; filing writes no Service; the reserved fields; the pending
 *       key; an unreadable Service answers as an absent one.
 *   (D) deciding: a bearer and the break-glass session are refused; a missing,
 *       malformed or wrong confirmation is refused before the step-up is
 *       consumed (the same token then decides); typed is required when
 *       self-prepared; one step-up per decision and no second one; the act runs
 *       as the decider with the decision's evidence; a stale item lapses; an
 *       executor refusal rolls back and stays pending; the TTL; narrowing only,
 *       the slug as its named edit; fingerprintConfirmation on another item is
 *       UNKNOWN_FIELD.
 *   (P) parity per plane (E537): the same filing stores the same change on
 *       MCP, REST, the CLI and the session door, and each refuses the reserved
 *       field alike; deciding is the dashboard's alone (stated omission).
 *
 * DESTRUCTIVE: writes principals, services, registrations, approvals, step-up
 * tokens and audit rows. It refuses any deployment database and any non-local
 * host, and FAILS — never skips — without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { replayInRolledBackTransaction, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';
import { generateSelfSignedCertificate } from './support/selfSignedCertificate';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: knowledge-source change requests are measured on stored approval, '
    + 'service, registration, step-up and audit rows, so this suite never skips. Load database/init.sql into a disposable '
    + 'database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The knowledge-source change-request suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 37).toString('base64') });
process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper';
delete process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS;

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
const { CHANGE_TARGET_TYPES, STORED_SESSION_TARGETS } = require('../utils/changeTargets');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(300_000);

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const FILE_158 = path.join(MIGRATIONS, '158_universal_change_requests.sql');
const FILE_176 = path.join(MIGRATIONS, '176_knowledge_source_change_targets.sql');
// Migration 178 (repository map RM-1, E538) restates approvals_target_type_check
// again, with the three knowledge-repository targets appended: the LIVE
// vocabulary is 178's, and a replay of 176 sets aside the rows only 178 admits.
const FILE_178 = path.join(MIGRATIONS, '178_knowledge_repositories.sql');
// KA-3: migration 179 restates it once more by name, 178's list with one type
// appended: the LIVE vocabulary is 179's, and a replay of 176 sets aside the
// rows only 178 or 179 admits (the 157-replay class, data half).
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
const FILE_207 = path.join(MIGRATIONS, '207_tool_registry.sql');
const FILE_216 = path.join(MIGRATIONS, '216_rc_approvals_target_type_union.sql');
const FILE_219 = path.join(MIGRATIONS, '219_connector_selectability.sql');
const FILE_228 = path.join(MIGRATIONS, '228_execution_setting_change_requests.sql');
// F7-QUOTA S2 (card 5908f92c) - reserved slot 232 (230-231 held in RESERVED): principal.quota appended.
const FILE_232 = path.join(MIGRATIONS, '232_principal_quota_overrides.sql');
// Runner identity S1 (card 7ad3f3f0) - reserved slot 234 (233 held in RESERVED): connector.invoker_disclosure appended.
const FILE_234 = path.join(MIGRATIONS, '234_invoker_provenance_and_disclosure.sql');
const CONFIGURATION = 'knowledge.source_configuration';
const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const REGISTER = 'knowledge.source_register';
const CERTIFICATE = 'knowledge.source_certificate';
const REASON = 'Knowledge-source drill: my installer printed this bundle and the source should be registered.';
const SYSTEM_ACTOR = { handle: 'ka2-suite', authMethod: 'system' as const };

let server: http.Server;
let origin: string;
let cliHome: string;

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

interface Caller { label: string; principalId: string; accountId: string; credentialId?: string; token?: string; headers: Record<string, string> }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method, headers: { 'Content-Type': 'application/json', ...who.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const sha256Of = (pem: string): string => crypto.createHash('sha256').update(new crypto.X509Certificate(pem).raw).digest('hex');
const display = (sha: string): string => (sha.toUpperCase().match(/.{2}/g) ?? []).join(':');

async function makeAccount(role: string, label: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`ka2-${label}-${tag()}`, role]);
  return String(result.rows[0].id);
}

async function sessionFor(label: string, accountId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId: accountId });
  return { label, principalId: accountId, accountId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function person(label: string, role: string): Promise<Caller> {
  return sessionFor(label, await makeAccount(role, label));
}

async function credentialOf(label: string, accountId: string, principalId: string, scopes: string[]): Promise<Caller> {
  const issued = await principalService.issueCredential({ principalId, scopes, label: `ka2-${tag()}`, transport: 'any' }, SYSTEM_ACTOR);
  return { label, principalId, accountId, credentialId: String(issued.credentialId), token: issued.fullKey,
    headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

const FILER_SCOPES = ['principals:read', 'tasks:read'];

async function connectorOf(label: string, accountId: string, scopes: string[] = FILER_SCOPES): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'knowledge-source change drill connector', $3::jsonb) RETURNING id`,
    [`ka2-${label}-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  return credentialOf(label, accountId, String(created.rows[0].id), scopes);
}

/** An Agent bound to a fresh open Task, under a Connector of `accountId`. */
async function agentOf(label: string, accountId: string): Promise<Caller> {
  const parent = await connectorOf(`${label}-parent`, accountId);
  const task = await pool.query(`INSERT INTO tasks (title, status) VALUES ($1, 'todo') RETURNING id`, [`ka2-agent-task-${tag()}`]);
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`ka2-${label}-${tag()}`, parent.principalId, String(task.rows[0].id), JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  return credentialOf(label, accountId, String(created.rows[0].id), FILER_SCOPES);
}

/** The break-glass dashboard token of an orchestrator Account (authMethod dashboard_jwt). */
async function breakGlass(): Promise<Caller> {
  const handle = `ka2-breakglass-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'orchestrator') RETURNING id`,
    [handle])).rows[0].id);
  const token = jwt.sign({ v: 2, sub: id, handle, kind: 'human' }, process.env.JWT_SECRET, { expiresIn: '10m' });
  return { label: 'break-glass', principalId: id, accountId: id, headers: { Authorization: `Bearer ${token}` } };
}

// ── MCP and the CLI ───────────────────────────────────────────────────────────

async function rawMcp(who: Caller, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: who.headers.Authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await response.text());
  return { text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json)), isError: Boolean(json?.result?.isError) || Boolean(json?.error) };
}

const bootstrapped = new Set<string>();
async function mcp(who: Caller, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  if (!bootstrapped.has(who.token!)) {
    const brief = await rawMcp(who, 'relayhall_brief_compile', { session: true });
    expect({ who: who.label, bootstrap: brief.isError ? brief.text : 'ok' }).toEqual({ who: who.label, bootstrap: 'ok' });
    bootstrapped.add(who.token!);
  }
  return rawMcp(who, name, args);
}

function cli(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, ...args],
      { env: { ...process.env, RELAYHALL_TOKEN: token, HOME: cliHome }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

function writeJson(name: string, value: unknown): string {
  const file = path.join(cliHome, `${name}-${tag()}.json`);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

// ── fixtures ──────────────────────────────────────────────────────────────────

const DESCRIPTOR_V2 = {
  options: [],
  knowledgeSource: {
    classes: [{ key: 'notes', content: 'docs' }], compartments: [], protocol_version: 2,
    compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'],
  },
};

interface Bundle { bundle: Record<string, unknown>; sha: string; slug: string; host: string }

/** A format /2 bundle for a fresh host: its own self-signed certificate naming the endpoint host. */
function bundleFor(label: string, certificate?: { cert: string }, host?: string): Bundle {
  const name = host ?? `ka2-${label}-${tag()}.example.test`;
  const cert = certificate ?? generateSelfSignedCertificate({ commonName: name, dnsNames: [name], serverLeaf: true });
  const sha = sha256Of(cert.cert);
  const slug = `ka2-${label}-${tag()}`;
  return {
    sha, slug, host: name,
    bundle: {
      schema: 'rh.knowledge-source.registration/2', name: `KA2 ${label}`, slug,
      endpoint: `https://${name}/knowledge/search`, descriptor: DESCRIPTOR_V2, certificateSha256: sha, certificatePem: cert.cert,
    },
  };
}

type Filed = { ok: true; id: string } | { ok: false; status: number; code: string; body: any };

/** FILE on the bearer door (POST /delegation/access-requests, kind change). */
async function fileRest(who: Caller, body: Record<string, unknown>): Promise<Filed> {
  const answered = await call(who, 'POST', '/delegation/access-requests', { kind: 'change', reason: REASON, ...body });
  if (answered.status === 202) return { ok: true, id: String(answered.json.approval.id) };
  return { ok: false, status: answered.status, code: String(answered.json?.code), body: answered.json };
}

async function fileSession(who: Caller, body: Record<string, unknown>): Promise<Filed> {
  const answered = await call(who, 'POST', '/approvals/requests', { kind: 'change', reason: REASON, ...body });
  if (answered.status === 202) return { ok: true, id: String(answered.json.approval.id) };
  return { ok: false, status: answered.status, code: String(answered.json?.code), body: answered.json };
}

async function fileOk(who: Caller, body: Record<string, unknown>): Promise<string> {
  const filed = await fileRest(who, body);
  if (!filed.ok) throw new Error(`expected the filing to succeed, got ${filed.code}: ${JSON.stringify(filed.body)}`);
  return filed.id;
}

async function decide(decider: Caller, approvalId: string, decision: 'approve' | 'deny', body: Record<string, unknown> = {},
  token?: { token: string; tokenId: string }): Promise<Answer & { tokenId: string; token: string }> {
  const stepUp = token ?? await stepUpService.mint(decider.principalId, 'approval.decide', approvalId, 'password');
  const answered = await call(decider, 'POST', `/approvals/${approvalId}/${decision}`, { stepUpToken: stepUp.token, ...body });
  return { ...answered, tokenId: stepUp.tokenId, token: stepUp.token };
}

async function approvalRow(id: string): Promise<any> {
  return (await pool.query('SELECT * FROM approvals WHERE id = $1', [id])).rows[0];
}

async function tokenConsumed(tokenId: string): Promise<boolean> {
  return (await pool.query('SELECT consumed_at FROM step_up_tokens WHERE id = $1', [tokenId])).rows[0]?.consumed_at != null;
}

async function servicesNamed(slug: string): Promise<number> {
  return (await pool.query('SELECT 1 FROM services WHERE slug = $1', [slug])).rows.length;
}

async function stepUpsFor(principalId: string, action: string): Promise<number> {
  return (await pool.query('SELECT 1 FROM step_up_tokens WHERE principal_id = $1 AND action = $2', [principalId, action])).rows.length;
}

const typed = (sha: string) => ({ mode: 'typed', value: display(sha) });
const checked = (sha: string) => ({ mode: 'checked', value: sha });

/** Register a pinned source through the DIRECT route (an administrator session + its own step-up). */
async function registerDirect(admin: Caller, b: Bundle): Promise<string> {
  const token = await stepUpService.mint(admin.principalId, 'knowledge.source.register', b.sha, 'password');
  const answer = await call(admin, 'POST', '/knowledge-source-registrations', {
    bundle: b.bundle, confirmedFingerprint: display(b.sha), confirmation: 'checked', stepUpToken: token.token,
  });
  expect({ status: answer.status, code: answer.json?.code }).toEqual({ status: 201, code: undefined });
  return String(answer.json.registration.service.id);
}

/** A fresh Connector of MEMBER's Account: the request quota (5 pending per filer) is per filing principal. */
async function memberFiler(): Promise<Caller> {
  return connectorOf('member-filer', MEMBER.principalId);
}

let ADMIN: Caller;      // role admin: a root session
let OPERATOR: Caller;   // role operator: an administrator session
let MEMBER: Caller;     // an ordinary user session
let ADMIN_CONN: Caller; // ADMIN's own Connector: self-prepared items
let MEMBER_CONN: Caller;
let MEMBER_AGENT: Caller;

beforeAll(async () => {
  const probeDb = await pool.query('SELECT current_database() AS db');
  expect(String(probeDb.rows[0].db)).toBe(TEST_DB_NAME);
  cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ka2-cli-'));
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ADMIN = await person('admin', 'admin');
  OPERATOR = await person('operator', 'operator');
  MEMBER = await person('member', 'user');
  ADMIN_CONN = await connectorOf('admin-conn', ADMIN.principalId);
  MEMBER_CONN = await connectorOf('member-conn', MEMBER.principalId);
  MEMBER_AGENT = await agentOf('member-agent', MEMBER.principalId);
});

afterAll(async () => {
  delete process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (cliHome) fs.rmSync(cliHome, { recursive: true, force: true });
  await pool.end();
});

// ═════════════════════════════ (M) migration 176 ═════════════════════════════

/** The IN list of approvals_target_type_check as a migration file writes it. */
function vocabularyOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const start = text.indexOf('ADD CONSTRAINT approvals_target_type_check');
  if (start < 0) throw new Error(`approvals_target_type_check is not in ${path.basename(file)}`);
  return [...text.slice(start, text.indexOf('));', start)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
}

describe('(M) migration 176', () => {
  it('M1: re-applies twice in a rolled-back transaction and changes nothing', async () => {
    const sql = fs.readFileSync(FILE_176, 'utf8');
    await replayInRolledBackTransaction(pool, 'the replay of migration 176', async (client) => {
      // A change row of a type only 178 or 179 admits (another suite on this
      // database may have written one) cannot pass 176's narrower CHECK, by design.
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_176));
      await client.query(sql);
      await client.query(sql);
    });
  });

  it("M2: its CHECK is 158's, in 158's order, with exactly knowledge.source_register and knowledge.source_certificate appended", () => {
    expect(vocabularyOf(FILE_176)).toEqual([...vocabularyOf(FILE_158), REGISTER, CERTIFICATE]);
    // ONE constraint restated, nothing else: two statements and no other DDL.
    const statements = fs.readFileSync(FILE_176, 'utf8').split('\n').filter((line) => /^(ALTER|CREATE|DROP|UPDATE|INSERT|DELETE)\b/.test(line));
    expect(statements).toEqual([
      'ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_target_type_check;',
      'ALTER TABLE approvals ADD CONSTRAINT approvals_target_type_check',
    ]);
  });

  it('M3: the live CHECK admits exactly CHANGE_TARGET_TYPES, the vocabulary the service files', async () => {
    const def = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approvals_target_type_check' AND conrelid = 'approvals'::regclass`))
      .rows[0].def);
    const live = [...def.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1]);
    expect(live).toEqual([...CHANGE_TARGET_TYPES]);
    // The latest migration restating the CHECK by name is 179 (KA-3): 178's list, in 178's
    // order, with exactly knowledge.source_configuration appended; 178's is 176's with
    // exactly the three repository targets appended.
    expect(vocabularyOf(FILE_198)).toEqual([...vocabularyOf(FILE_190), 'connector.object_cap']);
    expect(live).toEqual(vocabularyOf(FILE_234));
    expect(vocabularyOf(FILE_228)).toEqual([...vocabularyOf(FILE_219), 'task.execution_settings']);
    expect(vocabularyOf(FILE_232)).toEqual([...vocabularyOf(FILE_228), 'principal.quota']);
    expect(vocabularyOf(FILE_234)).toEqual([...vocabularyOf(FILE_232), 'connector.invoker_disclosure']);
    expect(vocabularyOf(FILE_219)).toEqual([...vocabularyOf(FILE_216), 'task.connector_selection', 'service.selectability_share']);
    expect(vocabularyOf(FILE_216)).toEqual([...vocabularyOf(FILE_207), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(FILE_219)).toEqual([...vocabularyOf(FILE_216), 'task.connector_selection', 'service.selectability_share']);
    expect(vocabularyOf(FILE_202)).toEqual([...vocabularyOf(FILE_200), 'knowledge.repository_rebuild', 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(FILE_200)).toEqual([...vocabularyOf(FILE_198), 'gateway.installation_bind', 'gateway.venue_override', 'gateway.venue_bind', 'identity.platform_link_revoke']);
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
    expect(vocabularyOf(FILE_179)).toEqual([...vocabularyOf(FILE_178), CONFIGURATION]);
    expect(vocabularyOf(FILE_178)).toEqual([...vocabularyOf(FILE_176),
      'knowledge.repository_attach', 'knowledge.repository_unregister', 'knowledge.repository_erase']);
  });

  it("M4: the upgrade from 158's vocabulary applies over every row it admitted, and the new types are refused before it and admitted after", async () => {
    const probe = async (client: any, targetType: string): Promise<string | null> => {
      await client.query('SAVEPOINT probe');
      try {
        await client.query(
          `INSERT INTO approvals (kind, status, requester_principal_id, session_evidence, requested_scopes, pending_expires_at,
             target_type, target_id, change_spec, reason)
           VALUES ('change', 'pending', $1, '{}'::jsonb, '[]'::jsonb, NOW() + INTERVAL '1 day', $2, 'probe', '{}'::jsonb, $3)`,
          [MEMBER.principalId, targetType, REASON]);
        await client.query('SET CONSTRAINTS ALL DEFERRED');
        return null;
      } catch (e: any) {
        return String(e?.code);
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT probe');
      }
    };
    await replayInRolledBackTransaction(pool, 'the upgrade from 158 to 176', async (client) => {
      // Down to 158's vocabulary (no row of a 176-only type exists in this transaction), then up.
      // Rows of a type only 178 or 179 admits are set aside first, as for the replay above.
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_176));
      await client.query('DELETE FROM approvals WHERE target_type = ANY($1::text[])', [[REGISTER, CERTIFICATE]]);
      await client.query(`ALTER TABLE approvals DROP CONSTRAINT approvals_target_type_check;
        ALTER TABLE approvals ADD CONSTRAINT approvals_target_type_check CHECK (target_type IS NULL OR target_type IN (${
  vocabularyOf(FILE_158).map((type) => `'${type}'`).join(', ')}))`);
      expect(await probe(client, REGISTER)).toBe('23514');
      expect(await probe(client, CERTIFICATE)).toBe('23514');
      expect(await probe(client, 'grant.rows')).toBeNull();
      await client.query(fs.readFileSync(FILE_176, 'utf8'));
      expect(await probe(client, REGISTER)).toBeNull();
      expect(await probe(client, CERTIFICATE)).toBeNull();
      expect(await probe(client, 'knowledge.source_configuration')).toBe('23514');
    });
  });
});

// ═════════════════════════════ (F) filing ═════════════════════════════

describe('(F) filing: anyone the door admits prepares, and filing writes nothing', () => {
  it('F1: an Agent files a registration on the bearer door; nothing is registered; the pending key is the fingerprint', async () => {
    const b = bundleFor('f1');
    const id = await fileOk(MEMBER_AGENT, { targetType: REGISTER, change: { bundle: b.bundle, allowedNetworks: ['198.51.100.0/24'] } });
    const row = await approvalRow(id);
    expect([row.kind, row.status, row.target_type, row.target_id, row.target_objects, row.grantee_principal_id]).toEqual(['change', 'pending', REGISTER, b.sha, null, null]);
    const spec = row.change_spec;
    expect(spec.before).toEqual({ registered: false });
    expect(spec.requested).toEqual({ bundle: b.bundle, allowedNetworks: ['198.51.100.0/24'], slug: b.slug });
    expect(spec.facts).toEqual(expect.objectContaining({
      name: 'KA2 f1', slug: b.slug, endpoint: `https://${b.host}/knowledge/search`, certificateSha256: b.sha,
      endpointTrust: 'pinned', credentialReference: `knowledge-source/${b.slug}`, allowedNetworks: ['198.51.100.0/24'],
      certificate: expect.objectContaining({ sha256: b.sha }),
    }));
    const children = (await pool.query('SELECT object_id, owner_ids FROM approval_change_objects WHERE approval_id = $1', [id])).rows;
    expect(children.map((c: any) => c.object_id)).toEqual([b.sha]);
    expect(await servicesNamed(b.slug)).toBe(0);
    // A repeat by the same Account is CHANGE_PENDING naming the request.
    const again = await fileRest(MEMBER_AGENT, { targetType: REGISTER, change: { bundle: b.bundle } });
    expect(again.ok ? 'filed' : [again.status, again.code, again.body.approvalId]).toEqual([409, 'CHANGE_PENDING', id]);
  });

  it('F2: the reserved fields are refused FIELD_RESERVED and a filing without a bundle by name, nothing written', async () => {
    const b = bundleFor('f2');
    const before = (await pool.query('SELECT COUNT(*)::int AS n FROM approvals')).rows[0].n;
    for (const field of ['confirmedFingerprint', 'confirmation', 'fingerprintConfirmation', 'stepUpToken']) {
      const refused = await fileRest(MEMBER_CONN, { targetType: REGISTER, change: { bundle: b.bundle, [field]: display(b.sha) } });
      expect(refused.ok ? 'filed' : [refused.status, refused.code, refused.body.fields]).toEqual([422, 'FIELD_RESERVED', [field]]);
    }
    const bare = await fileRest(MEMBER_CONN, { targetType: REGISTER, change: { allowedNetworks: [] } });
    expect(bare.ok ? 'filed' : [bare.status, bare.code]).toEqual([422, 'INVALID_ACCESS_REQUEST']);
    const target = await fileRest(MEMBER_CONN, { targetType: REGISTER, targetId: crypto.randomUUID(), change: { bundle: b.bundle } });
    expect(target.ok ? 'filed' : [target.status, target.code]).toEqual([422, 'INVALID_ACCESS_REQUEST']);
    const invalid = await fileRest(MEMBER_CONN, { targetType: REGISTER, change: { bundle: { ...b.bundle, certificateSha256: 'nope' } } });
    expect(invalid.ok ? 'filed' : [invalid.status, invalid.code]).toEqual([422, 'REGISTRATION_FINGERPRINT_INVALID']);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM approvals')).rows[0].n).toBe(before);
  });

  it('F3: a certificate replacement on a Service the filer cannot read answers exactly as an absent one', async () => {
    const pinned = bundleFor('f3');
    const serviceId = await registerDirect(ADMIN, pinned);
    const next = generateSelfSignedCertificate({ commonName: pinned.host, dnsNames: [pinned.host], serverLeaf: true });
    const change = { certificatePem: next.cert, certificateSha256: sha256Of(next.cert), expectedCurrentSha256: pinned.sha };
    // A Connector whose own() reaches no object reads no Service.
    const blind = await connectorOf('f3-blind', MEMBER.principalId);
    await pool.query('UPDATE principals SET own_expression = $2::jsonb WHERE id = $1', [blind.principalId, JSON.stringify({ scopes: 'parent', objects: [] })]);
    principalService.invalidatePrincipals([blind.principalId]);
    const unreadable = await fileRest(blind, { targetType: CERTIFICATE, targetId: serviceId, change });
    const absent = await fileRest(blind, { targetType: CERTIFICATE, targetId: crypto.randomUUID(), change });
    expect(unreadable.ok || absent.ok).toBe(false);
    if (!unreadable.ok && !absent.ok) {
      expect([unreadable.status, unreadable.code]).toEqual([404, 'TARGET_NOT_FOUND']);
      expect(unreadable.body).toEqual(absent.body);
    }
    // A reader of the Service files it.
    const filed = await fileOk(await memberFiler(), { targetType: CERTIFICATE, targetId: serviceId, change });
    const spec = (await approvalRow(filed)).change_spec;
    expect(spec.before).toEqual({ certificateSha256: pinned.sha });
    expect(spec.facts).toEqual(expect.objectContaining({ serviceId, currentCertificateSha256: pinned.sha, certificate: expect.objectContaining({ sha256: change.certificateSha256 }) }));
    expect((await pool.query('SELECT knowledge_endpoint_certificate_sha256 AS sha FROM services WHERE id = $1', [serviceId])).rows[0].sha).toBe(pinned.sha);
  });
});

// ═════════════════════════════ (D) deciding ═════════════════════════════

describe('(D) deciding: a person on a stored session, one step-up, a confirmed fingerprint', () => {
  it('D1: a bearer cannot decide (the approvals surface refuses every bearer) and nothing is spent', async () => {
    const b = bundleFor('d1');
    const id = await fileOk(await memberFiler(), { targetType: REGISTER, change: { bundle: b.bundle } });
    const adminBearer = await connectorOf('d1-admin-bearer', ADMIN.principalId, ['principals:read', 'services:read']);
    const answer = await call(adminBearer, 'POST', `/approvals/${id}/approve`, { fingerprintConfirmation: typed(b.sha) });
    expect([401, 403]).toContain(answer.status);
    expect((await approvalRow(id)).status).toBe('pending');
    expect(await servicesNamed(b.slug)).toBe(0);
  });

  it('D2: the break-glass session is refused DECIDER_SESSION_KIND; the token is not consumed and the item stays pending', async () => {
    expect(STORED_SESSION_TARGETS).toEqual(expect.arrayContaining([REGISTER, CERTIFICATE]));
    const b = bundleFor('d2');
    const id = await fileOk(await memberFiler(), { targetType: REGISTER, change: { bundle: b.bundle } });
    const glass = await breakGlass();
    const answer = await decide(glass, id, 'approve', { fingerprintConfirmation: typed(b.sha) });
    expect([answer.status, answer.json?.code]).toEqual([403, 'DECIDER_SESSION_KIND']);
    expect(await tokenConsumed(answer.tokenId)).toBe(false);
    expect((await approvalRow(id)).status).toBe('pending');
  });

  it('D3: a missing, malformed or wrong confirmation is refused before the step-up is spent; the SAME token then decides, and only it is consumed', async () => {
    const b = bundleFor('d3');
    const id = await fileOk(MEMBER_AGENT, { targetType: REGISTER, change: { bundle: b.bundle, allowedNetworks: ['198.51.100.0/24'] } });
    const missing = await decide(ADMIN, id, 'approve');
    expect([missing.status, missing.json?.code]).toEqual([422, 'FINGERPRINT_CONFIRMATION_REQUIRED']);
    const token = { token: missing.token, tokenId: missing.tokenId };
    // The confirmation is read BEFORE the step-up: with no usable token at all the answer is still the confirmation's.
    const beforeStepUp = await call(ADMIN, 'POST', `/approvals/${id}/approve`, { stepUpToken: 'not-a-step-up-token' });
    expect([beforeStepUp.status, beforeStepUp.json?.code]).toEqual([422, 'FINGERPRINT_CONFIRMATION_REQUIRED']);
    const malformed = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: { mode: 'glanced', value: b.sha } }, token);
    expect([malformed.status, malformed.json?.code]).toEqual([422, 'FINGERPRINT_CONFIRMATION_REQUIRED']);
    const novalue = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: { mode: 'checked' } }, token);
    expect([novalue.status, novalue.json?.code]).toEqual([422, 'FINGERPRINT_CONFIRMATION_REQUIRED']);
    const wrong = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: typed(crypto.randomBytes(32).toString('hex')) }, token);
    expect([wrong.status, wrong.json?.code]).toEqual([422, 'FINGERPRINT_MISMATCH']);
    expect(await tokenConsumed(token.tokenId)).toBe(false);
    expect((await approvalRow(id)).status).toBe('pending');
    const denials = (await pool.query(
      `SELECT metadata->>'refusal' AS refusal FROM audit_events WHERE action = 'approval.decide' AND outcome = 'denied' AND resource_id = $1 ORDER BY occurred_at, id`,
      [id])).rows.map((r: any) => r.refusal);
    expect(denials).toEqual(['FINGERPRINT_CONFIRMATION_REQUIRED', 'FINGERPRINT_CONFIRMATION_REQUIRED', 'FINGERPRINT_CONFIRMATION_REQUIRED', 'FINGERPRINT_CONFIRMATION_REQUIRED', 'FINGERPRINT_MISMATCH']);

    const registerTokensBefore = await stepUpsFor(ADMIN.principalId, 'knowledge.source.register');
    const approved = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: checked(b.sha) }, token);
    expect([approved.status, approved.json?.approval?.status]).toEqual([200, 'approved']);
    expect(await tokenConsumed(token.tokenId)).toBe(true);
    // ONE step-up for the decision: no knowledge.source.register token was minted or consumed.
    expect(await stepUpsFor(ADMIN.principalId, 'knowledge.source.register')).toBe(registerTokensBefore);

    const row = await approvalRow(id);
    expect([row.status, row.decider_standing, row.applied_at !== null]).toEqual(['approved', 'root', true]);
    const serviceId = String(row.applied_effect.serviceId);
    const service = (await pool.query(
      `SELECT slug, status, knowledge_query_endpoint, knowledge_endpoint_trust, knowledge_endpoint_certificate_sha256, knowledge_allowed_networks
         FROM services WHERE id = $1`, [serviceId])).rows[0];
    expect([service.slug, service.status, service.knowledge_query_endpoint, service.knowledge_endpoint_trust, service.knowledge_endpoint_certificate_sha256])
      .toEqual([b.slug, 'published', `https://${b.host}/knowledge/search`, 'pinned', b.sha]);
    expect(service.knowledge_allowed_networks).toEqual(['198.51.100.0/24']);
    const registration = (await pool.query('SELECT * FROM knowledge_source_registrations WHERE service_id = $1', [serviceId])).rows[0];
    expect([registration.certificate_sha256, registration.fingerprint_confirmation, String(registration.confirmed_by), String(registration.step_up_token_id)])
      .toEqual([b.sha, 'checked', ADMIN.principalId, token.tokenId]);
    const audit = (await pool.query(
      `SELECT actor_principal_id, metadata FROM audit_events WHERE action = 'knowledge.source.register' AND outcome = 'success' AND resource_id = $1`,
      [serviceId])).rows;
    expect(audit).toHaveLength(1);
    expect(String(audit[0].actor_principal_id)).toBe(ADMIN.principalId);
    expect(audit[0].metadata).toEqual(expect.objectContaining({
      approvalId: id, stepUpTokenId: token.tokenId, stepUpMethod: 'password', fingerprintConfirmation: 'checked', certificateSha256: b.sha,
    }));
    // A repeat approve is APPROVAL_NOT_PENDING.
    const repeat = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: checked(b.sha) });
    expect([repeat.status, repeat.json?.code]).toEqual([409, 'APPROVAL_NOT_PENDING']);
  });

  it('D4: self-prepared: the filer\'s own Account decides it, typed only; a tick is refused with the token intact; the hub says so', async () => {
    const b = bundleFor('d4');
    const id = await fileOk(ADMIN_CONN, { targetType: REGISTER, change: { bundle: b.bundle } });
    const hub = await call(ADMIN, 'GET', '/approvals?view=hub');
    const item = (hub.json.approvals as any[]).find((entry) => entry.id === id);
    expect([item?.view, item?.decidable, item?.fingerprintConfirmation, item?.decisionRefusal])
      .toEqual(['decider', true, { required: true, typedRequired: true }, null]);
    const ticked = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: checked(b.sha) });
    expect([ticked.status, ticked.json?.code]).toEqual([422, 'FINGERPRINT_CONFIRMATION_TYPED_REQUIRED']);
    expect(await tokenConsumed(ticked.tokenId)).toBe(false);
    const approved = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: typed(b.sha) }, { token: ticked.token, tokenId: ticked.tokenId });
    expect([approved.status, approved.json?.approval?.status]).toEqual([200, 'approved']);
    const registration = (await pool.query(
      'SELECT fingerprint_confirmation FROM knowledge_source_registrations WHERE service_id = $1', [(await approvalRow(id)).applied_effect.serviceId])).rows[0];
    expect(registration.fingerprint_confirmation).toBe('typed');
    // Another administrator deciding another's request may tick.
    const other = bundleFor('d4-other');
    const otherId = await fileOk(ADMIN_CONN, { targetType: REGISTER, change: { bundle: other.bundle } });
    const otherHub = await call(OPERATOR, 'GET', '/approvals?view=hub');
    expect(((otherHub.json.approvals as any[]).find((entry) => entry.id === otherId))?.fingerprintConfirmation).toEqual({ required: true, typedRequired: false });

    // KA-2 parity: plain GET /approvals (Access Manager queue) and GET /approvals/:id attach the same fingerprintConfirmation as Hub.
    const adminQueue = await call(ADMIN, 'GET', '/approvals?status=pending');
    expect(adminQueue.status).toBe(200);
    expect(((adminQueue.json.approvals as any[]).find((entry) => entry.id === otherId))?.fingerprintConfirmation).toEqual({ required: true, typedRequired: true });
    const operatorQueue = await call(OPERATOR, 'GET', '/approvals?status=pending');
    expect(operatorQueue.status).toBe(200);
    expect(((operatorQueue.json.approvals as any[]).find((entry) => entry.id === otherId))?.fingerprintConfirmation).toEqual({ required: true, typedRequired: false });
    const adminDetail = await call(ADMIN, 'GET', `/approvals/${otherId}`);
    expect(adminDetail.status).toBe(200);
    expect(adminDetail.json.approval?.fingerprintConfirmation).toEqual({ required: true, typedRequired: true });
    const operatorDetail = await call(OPERATOR, 'GET', `/approvals/${otherId}`);
    expect(operatorDetail.status).toBe(200);
    expect(operatorDetail.json.approval?.fingerprintConfirmation).toEqual({ required: true, typedRequired: false });
    const byOperator = await decide(OPERATOR, otherId, 'approve', { fingerprintConfirmation: checked(other.sha) });
    expect([byOperator.status, (await approvalRow(otherId)).decider_standing]).toEqual([200, 'administrator']);
    // An ordinary user reads her own request as its requester and decides nothing.
    const mine = bundleFor('d4-member');
    const mineId = await fileOk(MEMBER_CONN, { targetType: REGISTER, change: { bundle: mine.bundle } });
    const memberHub = await call(MEMBER, 'GET', '/approvals?view=hub');
    const memberItem = (memberHub.json.approvals as any[]).find((entry) => entry.id === mineId);
    expect([memberItem?.view, memberItem?.decidable]).toEqual(['requester', false]);
    const memberDecides = await decide(MEMBER, mineId, 'approve', { fingerprintConfirmation: typed(mine.sha) });
    expect(memberDecides.status).toBe(403);
    expect(await tokenConsumed(memberDecides.tokenId)).toBe(false);

    // Self-prepared certificate replacement also requires typed confirmation; checked stays refused with token intact.
    const certOrig = bundleFor('d4-cert');
    const certServiceId = await registerDirect(ADMIN, certOrig);
    const certNext = generateSelfSignedCertificate({ commonName: certOrig.host, dnsNames: [certOrig.host], serverLeaf: true });
    const certNextSha = sha256Of(certNext.cert);
    const certSelfId = await fileOk(ADMIN_CONN, {
      targetType: CERTIFICATE, targetId: certServiceId,
      change: { certificatePem: certNext.cert, certificateSha256: certNextSha, expectedCurrentSha256: certOrig.sha },
    });
    const certTicked = await decide(ADMIN, certSelfId, 'approve', { fingerprintConfirmation: checked(certNextSha) });
    expect([certTicked.status, certTicked.json?.code]).toEqual([422, 'FINGERPRINT_CONFIRMATION_TYPED_REQUIRED']);
    expect(await tokenConsumed(certTicked.tokenId)).toBe(false);
    const certApproved = await decide(ADMIN, certSelfId, 'approve', { fingerprintConfirmation: typed(certNextSha) },
      { token: certTicked.token, tokenId: certTicked.tokenId });
    expect([certApproved.status, certApproved.json?.approval?.status]).toEqual([200, 'approved']);

    // An administrator self-filing another target type whose self-decision is refused stays refused even on a stored session.
    const adminConnectorId = String((await pool.query(
      `INSERT INTO services (slug, name, description, kind, status, principal_id)
       VALUES ($1, $2, '', 'connector', 'published', $3) RETURNING id`,
      [`ka2-invoker-${tag()}`, 'KA2 self-file connector', ADMIN_CONN.principalId])).rows[0].id);
    const adminInvokerSelf = await fileSession(ADMIN, {
      targetType: 'connector.invoker_disclosure', targetId: adminConnectorId, change: { pushEnabled: false },
    });
    if (!adminInvokerSelf.ok) throw new Error(`expected admin invoker disclosure filing to succeed: ${adminInvokerSelf.code}`);
    const adminSelfDecide = await decide(ADMIN, adminInvokerSelf.id, 'approve');
    expect([adminSelfDecide.status, adminSelfDecide.json?.code]).toEqual([403, 'SELF_DECISION_REFUSED']);
    expect(await tokenConsumed(adminSelfDecide.tokenId)).toBe(false);
    const operatorDecide = await decide(OPERATOR, adminInvokerSelf.id, 'approve');
    expect([operatorDecide.status, operatorDecide.json?.approval?.status]).toEqual([200, 'approved']);

    // Operator self-filing a root-only target type is refused APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR.
    const opGrantId = String((await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ('principal', $1, 'service', $2, 'read') RETURNING id`,
      [MEMBER.principalId, certServiceId])).rows[0].id);
    const opSelfRevoke = await fileSession(OPERATOR, { targetType: 'grant.revoke', targetId: opGrantId, change: {} });
    if (!opSelfRevoke.ok) throw new Error(`expected operator grant.revoke filing to succeed: ${opSelfRevoke.code}`);
    const opSelfDecide = await decide(OPERATOR, opSelfRevoke.id, 'approve');
    expect([opSelfDecide.status, opSelfDecide.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    expect(await tokenConsumed(opSelfDecide.tokenId)).toBe(false);
  });

  it('D5: a stale item lapses: the endpoint taken after filing lapses it TARGET_CHANGED, committed, and nothing is registered', async () => {
    const b = bundleFor('d5');
    const id = await fileOk(await memberFiler(), { targetType: REGISTER, change: { bundle: b.bundle } });
    // The same endpoint, registered directly meanwhile under another certificate.
    const rival = bundleFor('d5-rival', undefined, b.host);
    await registerDirect(ADMIN, rival);
    const answer = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: typed(b.sha) });
    expect([answer.status, answer.json?.code, answer.json?.lapseReason]).toEqual([409, 'EDIT_STALE', 'TARGET_CHANGED']);
    const row = await approvalRow(id);
    expect([row.status, row.lapse_reason]).toEqual(['lapsed', 'TARGET_CHANGED']);
    expect(await servicesNamed(b.slug)).toBe(0);
  });

  it('D6: an executor refusal rolls the decision back: the item stays pending, the token unspent; the slug, renamed, then registers', async () => {
    const b = bundleFor('d6');
    const id = await fileOk(await memberFiler(), { targetType: REGISTER, change: { bundle: b.bundle } });
    // The derived reference name now resolves: the core function refuses it, inside the decision.
    process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({ [`knowledge-source/${b.slug}`]: { bearer: crypto.randomBytes(16).toString('hex') } });
    try {
      const refused = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: typed(b.sha) });
      expect([refused.status, refused.json?.code]).toEqual([409, 'REGISTRATION_CREDENTIAL_REFERENCE_TAKEN']);
      expect(await tokenConsumed(refused.tokenId)).toBe(false);
      expect((await approvalRow(id)).status).toBe('pending');
      expect(await servicesNamed(b.slug)).toBe(0);
      // K-C15: the slug is the register target's named edit; the decision applies the renamed one.
      const renamed = `${b.slug}-renamed`;
      const approved = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: typed(b.sha), editedChange: { slug: renamed } },
        { token: refused.token, tokenId: refused.tokenId });
      expect([approved.status, approved.json?.approval?.status]).toEqual([200, 'approved']);
      const row = await approvalRow(id);
      expect(row.change_spec.approved.slug).toBe(renamed);
      expect([await servicesNamed(b.slug), await servicesNamed(renamed)]).toEqual([0, 1]);
    } finally {
      delete process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS;
    }
  });

  it('D7: narrowing only: allowed networks to a subset; a wider set, an endpoint or a bundle is EDIT_ONLY_NARROWS; a certificate replacement takes no edit', async () => {
    const b = bundleFor('d7');
    const id = await fileOk(await memberFiler(), { targetType: REGISTER, change: { bundle: b.bundle, allowedNetworks: ['198.51.100.0/24', '203.0.113.0/24'] } });
    for (const edit of [
      { allowedNetworks: ['198.51.100.0/24', '192.0.2.0/24'] },
      { bundle: b.bundle },
      { endpoint: 'https://elsewhere.example.test/knowledge/search' },
    ]) {
      const refused = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: typed(b.sha), editedChange: edit });
      expect({ edit, status: refused.status, code: refused.json?.code }).toEqual({ edit, status: 422, code: 'EDIT_ONLY_NARROWS' });
      expect(await tokenConsumed(refused.tokenId)).toBe(false);
    }
    const approved = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: typed(b.sha), editedChange: { allowedNetworks: ['203.0.113.0/24'] } });
    expect(approved.status).toBe(200);
    const serviceId = (await approvalRow(id)).applied_effect.serviceId;
    expect((await pool.query('SELECT knowledge_allowed_networks AS n FROM services WHERE id = $1', [serviceId])).rows[0].n).toEqual(['203.0.113.0/24']);

    const pinned = bundleFor('d7-cert');
    const sourceId = await registerDirect(ADMIN, pinned);
    const next = generateSelfSignedCertificate({ commonName: pinned.host, dnsNames: [pinned.host], serverLeaf: true });
    const certId = await fileOk(ADMIN_CONN, { targetType: CERTIFICATE, targetId: sourceId,
      change: { certificatePem: next.cert, certificateSha256: sha256Of(next.cert), expectedCurrentSha256: pinned.sha } });
    const edited = await decide(ADMIN, certId, 'approve', { fingerprintConfirmation: typed(sha256Of(next.cert)), editedChange: { certificatePem: next.cert } });
    expect([edited.status, edited.json?.code]).toEqual([422, 'EDIT_ONLY_NARROWS']);
  });

  it('D8: a certificate replacement prepared by an Agent re-pins the source as the decider, with the decision as its evidence; a stale one lapses', async () => {
    const pinned = bundleFor('d8');
    const serviceId = await registerDirect(ADMIN, pinned);
    const granted = await call(ADMIN, 'POST', '/grants', { granteeType: 'principal', granteeId: MEMBER.principalId, resourceType: 'service', resourceId: serviceId, verb: 'read' });
    expect(granted.status).toBe(201);
    const next = generateSelfSignedCertificate({ commonName: pinned.host, dnsNames: [pinned.host], serverLeaf: true });
    const nextSha = sha256Of(next.cert);
    const id = await fileOk(MEMBER_AGENT, { targetType: CERTIFICATE, targetId: serviceId,
      change: { certificatePem: next.cert, certificateSha256: nextSha, expectedCurrentSha256: pinned.sha } });
    // A second, stale request: it expects the certificate the first one replaces.
    const later = generateSelfSignedCertificate({ commonName: pinned.host, dnsNames: [pinned.host], serverLeaf: true });
    const staleId = await fileOk(ADMIN_CONN, { targetType: CERTIFICATE, targetId: serviceId,
      change: { certificatePem: later.cert, certificateSha256: sha256Of(later.cert), expectedCurrentSha256: pinned.sha } });
    const revisionBefore = String((await pool.query('SELECT revision FROM services WHERE id = $1', [serviceId])).rows[0].revision);
    const wrong = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: typed(pinned.sha) });
    expect([wrong.status, wrong.json?.code]).toEqual([422, 'FINGERPRINT_MISMATCH']);
    const approved = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: checked(nextSha) }, { token: wrong.token, tokenId: wrong.tokenId });
    expect([approved.status, approved.json?.approval?.status]).toEqual([200, 'approved']);
    const service = (await pool.query('SELECT knowledge_endpoint_certificate_sha256 AS sha, revision FROM services WHERE id = $1', [serviceId])).rows[0];
    expect([service.sha, String(service.revision)]).toEqual([nextSha, revisionBefore]);
    const audit = (await pool.query(
      `SELECT actor_principal_id, metadata FROM audit_events WHERE action = 'knowledge.source.certificate_replace' AND outcome = 'success' AND resource_id = $1`,
      [serviceId])).rows;
    expect(audit).toHaveLength(1);
    expect([String(audit[0].actor_principal_id), audit[0].metadata.approvalId, audit[0].metadata.stepUpTokenId, audit[0].metadata.previousCertificateSha256])
      .toEqual([ADMIN.principalId, id, wrong.tokenId, pinned.sha]);
    expect(await stepUpsFor(ADMIN.principalId, 'knowledge.source.certificate_replace')).toBe(0);
    const stale = await decide(ADMIN, staleId, 'approve', { fingerprintConfirmation: typed(sha256Of(later.cert)) });
    expect([stale.status, stale.json?.code, stale.json?.lapseReason]).toEqual([409, 'EDIT_STALE', 'TARGET_CHANGED']);
    expect((await approvalRow(staleId)).status).toBe('lapsed');
    expect((await pool.query('SELECT knowledge_endpoint_certificate_sha256 AS sha FROM services WHERE id = $1', [serviceId])).rows[0].sha).toBe(nextSha);
  });

  it('D9: the pending TTL lapses an item at decide; a deny needs no confirmation and records the denial', async () => {
    const b = bundleFor('d9');
    const id = await fileOk(await memberFiler(), { targetType: REGISTER, change: { bundle: b.bundle } });
    expect(new Date((await approvalRow(id)).pending_expires_at).getTime() - Date.now()).toBeGreaterThan(6.9 * 24 * 3600_000);
    await pool.query("UPDATE approvals SET pending_expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [id]);
    const lapsed = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: typed(b.sha) });
    expect([lapsed.status, lapsed.json?.code]).toEqual([409, 'APPROVAL_LAPSED']);
    expect((await approvalRow(id)).status).toBe('lapsed');
    const other = bundleFor('d9-deny');
    const denyId = await fileOk(await memberFiler(), { targetType: REGISTER, change: { bundle: other.bundle } });
    const denied = await decide(ADMIN, denyId, 'deny', { reason: 'not this one' });
    expect([denied.status, (await approvalRow(denyId)).status]).toEqual([200, 'denied']);
  });

  it('D10: fingerprintConfirmation on any other item, and on a deny, is UNKNOWN_FIELD before the step-up is spent', async () => {
    const b = bundleFor('d10');
    const knowledge = await fileOk(await memberFiler(), { targetType: REGISTER, change: { bundle: b.bundle } });
    const onDeny = await decide(ADMIN, knowledge, 'deny', { fingerprintConfirmation: typed(b.sha) });
    expect([onDeny.status, onDeny.json?.code]).toEqual([422, 'UNKNOWN_FIELD']);
    expect(await tokenConsumed(onDeny.tokenId)).toBe(false);
    const conn = await connectorOf('d10-operator', OPERATOR.principalId, ['principals:read', 'tasks:read']);
    const target = await connectorOf('d10-target', MEMBER.principalId, ['principals:read', 'tasks:read']);
    const other = await fileOk(conn, { targetType: 'credential.scopes', targetId: target.credentialId, change: { scopes: ['principals:read', 'tasks:read', 'reports:read'] } });
    const answer = await decide(ADMIN, other, 'approve', { fingerprintConfirmation: typed(b.sha) });
    expect([answer.status, answer.json?.code, answer.json?.fields]).toEqual([422, 'UNKNOWN_FIELD', ['fingerprintConfirmation']]);
    expect(await tokenConsumed(answer.tokenId)).toBe(false);
    expect((await approvalRow(other)).status).toBe('pending');
    // Without the field the same item decides as before.
    const approved = await decide(ADMIN, other, 'approve', {}, { token: answer.token, tokenId: answer.tokenId });
    expect([approved.status, approved.json?.approval?.status]).toEqual([200, 'approved']);
  });

  it('D11: the apply checks the confirmation again in the transaction: a decision reaching the service without one, and the core function with a wrong one, are refused and roll back', async () => {
    const { approvalService } = require('../services/ApprovalService');
    const { applyKnowledgeSourceRegistration, parseRegistrationBundle } = require('../services/KnowledgeSourceRegistration');
    const b = bundleFor('d11');
    const filer = await connectorOf('d11-filer', await makeAccount('user', 'd11'));
    const id = await fileOk(filer, { targetType: REGISTER, change: { bundle: b.bundle } });
    const viewer = { principalId: ADMIN.principalId, isRoot: true, administratorOk: true, authMethod: 'session' };
    for (const fingerprintConfirmation of [undefined, typed(crypto.randomBytes(32).toString('hex'))]) {
      const token = await stepUpService.mint(ADMIN.principalId, 'approval.decide', id, 'password');
      let code: string | null = null;
      try {
        await approvalService.decide({
          approvalId: id, decision: 'approve', deciderPrincipalId: ADMIN.principalId, deciderViewer: viewer,
          deciderScopes: ['root'], stepUpToken: token.token, fingerprintConfirmation,
        }, { handle: 'ka2-direct', principalId: ADMIN.principalId, authMethod: 'session' });
      } catch (e: any) {
        code = String(e?.code);
      }
      expect({ sent: fingerprintConfirmation ?? null, code }).toEqual({
        sent: fingerprintConfirmation ?? null, code: fingerprintConfirmation ? 'FINGERPRINT_MISMATCH' : 'FINGERPRINT_CONFIRMATION_REQUIRED' });
      expect(await tokenConsumed(token.tokenId)).toBe(false);
    }
    expect((await approvalRow(id)).status).toBe('pending');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let code: string | null = null;
      try {
        await applyKnowledgeSourceRegistration(client, {
          bundle: parseRegistrationBundle(b.bundle, []), confirmation: 'typed', confirmedFingerprint: crypto.randomBytes(32).toString('hex'),
          allowedNetworks: [], principalId: ADMIN.principalId, actor: { handle: 'ka2-direct', principalId: ADMIN.principalId, authMethod: 'session' },
          evidence: { tokenId: crypto.randomUUID(), method: 'password', approvalId: id },
        });
      } catch (e: any) {
        code = String(e?.code);
      }
      expect(code).toBe('REGISTRATION_FINGERPRINT_NOT_CONFIRMED');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    expect(await servicesNamed(b.slug)).toBe(0);
  });
});

// ═════════════════════════════ (P) parity per plane ═════════════════════════════

describe('(P) parity per plane (E537): MCP, REST, the CLI and the session door', () => {
  it('P1: the same bundle files the same stored change on every plane, and each refuses the reserved field alike', async () => {
    const b = bundleFor('p1');
    const change = { bundle: b.bundle, allowedNetworks: ['198.51.100.0/24'] };
    const restConn = await connectorOf('p1-rest', await makeAccount('user', 'p1-rest'));
    const mcpConn = await connectorOf('p1-mcp', await makeAccount('user', 'p1-mcp'));
    const cliConn = await connectorOf('p1-cli', await makeAccount('user', 'p1-cli'));
    const sessionPerson = await person('p1-session', 'user');

    const rest = await fileOk(restConn, { targetType: REGISTER, change });
    const viaMcp = await mcp(mcpConn, 'relayhall_access_request', { action: 'file', kind: 'change', targetType: REGISTER, change, reason: REASON });
    expect(viaMcp.isError).toBe(false);
    const mcpId = String(JSON.parse(viaMcp.text).approval.id);
    const changeFile = writeJson('p1-change', { allowedNetworks: ['198.51.100.0/24'] });
    const bundleFile = writeJson('p1-bundle', b.bundle);
    const viaCli = await cli(cliConn.token!, ['access-request', 'file', '--kind', 'change', '--reason', REASON,
      '--bundle-file', bundleFile, '--change-file', changeFile]);
    expect({ code: viaCli.code, stderr: viaCli.stderr }).toEqual({ code: 0, stderr: '' });
    const cliId = String(JSON.parse(viaCli.stdout).approval.id);
    const session = await fileSession(sessionPerson, { targetType: REGISTER, change });
    if (!session.ok) throw new Error(`the session door refused: ${session.code}`);

    const specs = await Promise.all([rest, mcpId, cliId, session.id].map(async (id) => {
      const row = await approvalRow(id);
      return { targetType: row.target_type, targetId: row.target_id, before: row.change_spec.before, requested: row.change_spec.requested, facts: row.change_spec.facts };
    }));
    for (const spec of specs.slice(1)) expect(spec).toEqual(specs[0]);
    expect(specs[0].requested).toEqual({ bundle: b.bundle, allowedNetworks: ['198.51.100.0/24'], slug: b.slug });

    // The reserved field, alike on every plane.
    const reserved = { ...change, confirmedFingerprint: b.sha };
    const other = bundleFor('p1-reserved');
    const restRefused = await fileRest(restConn, { targetType: REGISTER, change: { ...reserved, bundle: other.bundle } });
    const mcpRefused = await mcp(mcpConn, 'relayhall_access_request', { action: 'file', kind: 'change', targetType: REGISTER, change: { ...reserved, bundle: other.bundle }, reason: REASON });
    const cliRefused = await cli(cliConn.token!, ['access-request', 'file', '--kind', 'change', '--reason', REASON,
      '--bundle-file', writeJson('p1-other', other.bundle), '--change-file', writeJson('p1-reserved', { confirmedFingerprint: b.sha })]);
    const sessionRefused = await fileSession(sessionPerson, { targetType: REGISTER, change: { ...reserved, bundle: other.bundle } });
    expect(restRefused.ok ? 'filed' : restRefused.code).toBe('FIELD_RESERVED');
    expect(sessionRefused.ok ? 'filed' : sessionRefused.code).toBe('FIELD_RESERVED');
    expect(mcpRefused.isError).toBe(true);
    expect(mcpRefused.text).toContain('FIELD_RESERVED');
    expect(cliRefused.code).not.toBe(0);
    expect(`${cliRefused.stdout}${cliRefused.stderr}`).toContain('FIELD_RESERVED');
  });

  it('P2: the preview names both targets as requestable on every filing door, with their fields, decided by root or an administrator', async () => {
    const restPreview = await call(MEMBER_CONN, 'GET', `/delegation/access-requests/preview?targetType=${REGISTER}`);
    const sessionPreview = await call(MEMBER, 'GET', `/approvals/requests/preview?targetType=${REGISTER}`);
    const mcpPreview = await mcp(MEMBER_CONN, 'relayhall_access_request', { action: 'preview', targetType: REGISTER });
    const entries = [restPreview.json, sessionPreview.json, JSON.parse(mcpPreview.text)].map((body) => (body.requestable as any[])
      .map((entry) => ({ targetType: entry.targetType, grantees: entry.grantees, fields: entry.fields, deciders: entry.deciders.map((d: any) => d.standing) })));
    expect(entries[0]).toEqual([{ targetType: REGISTER, grantees: 'none', fields: ['bundle', 'allowedNetworks', 'slug', 'fulfils'], deciders: ['root', 'administrator'] }]);
    expect(entries[1]).toEqual(entries[0]);
    expect(entries[2]).toEqual(entries[0]);
  });
});

// ═════════════════════════════ (M177) migration 177 ═════════════════════════════

const FILE_177 = path.join(MIGRATIONS, '177_knowledge_source_request_notice.sql');

describe('(M177) migration 177: the fulfilled state of a request for a new source', () => {
  it('M177-1: re-applies twice in a rolled-back transaction, and the live status CHECK is 177\'s, the only one on approvals', async () => {
    const sql = fs.readFileSync(FILE_177, 'utf8');
    await replayInRolledBackTransaction(pool, 'the replay of migration 177', async (client) => {
      await client.query(sql);
      await client.query(sql);
    });
    const checks = (await pool.query(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'approvals'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%status = ANY%'
          AND pg_get_constraintdef(oid) NOT LIKE '%kind%'`)).rows;
    expect(checks.map((row: any) => row.conname)).toEqual(['approvals_status_check']);
    expect([...String(checks[0].def).matchAll(/'([a-z]+)'::text/g)].map((m) => m[1]))
      .toEqual(['pending', 'approved', 'denied', 'collected', 'lapsed', 'fulfilled']);
    const actions = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approval_events_action_check'`)).rows[0].def);
    expect(actions).toContain("'approval.fulfilled'::text");
  });

  it('M177-2: the upgrade from 098/158\'s texts applies over every row they admitted; fulfilled is refused before it, admitted after, terminal, and only a decided register change with its link', async () => {
    const reason = 'M177 probe: please register the source the team handbook lives in.';
    const requester = MEMBER.principalId;
    const probe = async (client: any, sql: string, params: unknown[]): Promise<string | null> => {
      await client.query('SAVEPOINT probe');
      try { await client.query(sql, params); await client.query('SET CONSTRAINTS ALL IMMEDIATE'); return null; }
      catch (e: any) { return String(e?.code); }
      finally { await client.query('ROLLBACK TO SAVEPOINT probe'); }
    };
    const notice = async (client: any): Promise<string> => {
      // A probe may leave the constraints IMMEDIATE; the row's children follow it.
      await client.query('SET CONSTRAINTS ALL DEFERRED');
      const id = String((await client.query(
        `INSERT INTO approvals (kind, status, requester_principal_id, session_evidence, requested_scopes, pending_expires_at,
           target_type, target_id, change_spec, reason)
         VALUES ('change', 'pending', $1, '{}'::jsonb, '[]'::jsonb, NOW() + INTERVAL '1 day', $2, $3,
           '{"type":"knowledge.source_register","before":{"registered":false},"requested":{}}'::jsonb, $4) RETURNING id`,
        [requester, REGISTER, crypto.randomBytes(32).toString('hex'), reason])).rows[0].id);
      await client.query(
        `INSERT INTO approval_change_objects (approval_id, ordinal, target_type, object_id, requester_account_id)
         SELECT id, 0, target_type, target_id, requester_principal_id FROM approvals WHERE id = $1`, [id]);
      return id;
    };
    const fulfil = `UPDATE approvals SET status = 'fulfilled', decided_at = NOW(), decided_by_principal_id = $2, decider_standing = 'root',
                      applied_effect = $3::jsonb WHERE id = $1`;
    await replayInRolledBackTransaction(pool, 'the upgrade from 158 to 177', async (client) => {
      // Down to the earlier texts (no fulfilled row or ledger row exists in this transaction), then up.
      // The ledger is append-only (098's trigger): off for this rolled-back transaction only.
      await client.query('ALTER TABLE approval_events DISABLE TRIGGER trg_approval_events_append_only');
      await client.query("DELETE FROM approval_events WHERE action = 'approval.fulfilled'");
      await client.query("DELETE FROM approvals WHERE status = 'fulfilled'");
      await client.query(`ALTER TABLE approvals DROP CONSTRAINT approvals_status_check;
        ALTER TABLE approvals ADD CONSTRAINT approvals_status_check CHECK (status IN ('pending', 'approved', 'denied', 'collected', 'lapsed'))`);
      const v158 = fs.readFileSync(FILE_158, 'utf8');
      for (const name of ['approvals_lifecycle_stamps', 'approval_events_action_check']) {
        const table = name.startsWith('approval_events') ? 'approval_events' : 'approvals';
        const head = `ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK`;
        const start = v158.indexOf(head);
        const end = v158.indexOf(';', v158.indexOf(name === 'approvals_lifecycle_stamps' ? '\n);' : "'approval.reverted'", start));
        await client.query(`ALTER TABLE ${table} DROP CONSTRAINT ${name}; ${v158.slice(start, end)}`);
      }
      const before = await notice(client);
      expect(await probe(client, fulfil, [before, ADMIN.principalId, '{"fulfilledBy":{}}'])).toBe('23514');
      // The new row's deferred child check fires first: ALTER TABLE refuses pending trigger events.
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      await client.query(fs.readFileSync(FILE_177, 'utf8'));
      await client.query('SET CONSTRAINTS ALL DEFERRED');
      // Every row the earlier texts admitted is still admitted (the ADD above validated them all).
      const id = await notice(client);
      expect(await probe(client, fulfil, [id, ADMIN.principalId, null])).toBe('23514');
      expect(await probe(client, `UPDATE approvals SET status = 'fulfilled', decided_at = NOW(), applied_effect = '{}'::jsonb WHERE id = $1`, [id])).toBe('23514');
      await client.query(fulfil, [id, ADMIN.principalId, '{"fulfilledBy":{}}']);
      expect(await probe(client, "INSERT INTO approval_events (approval_id, action, actor_handle, metadata) VALUES ($1, 'approval.fulfilled', 'm177', '{}'::jsonb)", [id])).toBeNull();
      // Terminal: no way out of fulfilled.
      for (const status of ['pending', 'approved', 'denied', 'lapsed']) {
        expect({ status, code: await probe(client, `UPDATE approvals SET status = $2, lapse_reason = 'WITHDRAWN' WHERE id = $1`, [id, status]) })
          .toEqual({ status, code: '23514' });
      }
      // Only a register change: a fulfilled grant.rows change is refused.
      await client.query('SET CONSTRAINTS ALL DEFERRED');
      const other = String((await client.query(
        `INSERT INTO approvals (kind, status, requester_principal_id, session_evidence, requested_scopes, pending_expires_at,
           target_type, target_objects, change_spec, reason)
         VALUES ('change', 'pending', $1, '{}'::jsonb, '[]'::jsonb, NOW() + INTERVAL '1 day', 'grant.rows',
           '[{"type":"task","id":null}]'::jsonb, '{"type":"grant.rows","before":{},"requested":{}}'::jsonb, $2) RETURNING id`,
        [requester, reason])).rows[0].id);
      await client.query(`INSERT INTO approval_change_objects (approval_id, ordinal, target_type, object_id, requester_account_id) VALUES ($1, 0, 'grant.rows', 'task:*', $2)`, [other, requester]);
      expect(await probe(client, fulfil, [other, ADMIN.principalId, '{"fulfilledBy":{}}'])).toBe('23514');
    });
  });
});

// ═════════════════════════════ (N) a request for a new source ═════════════════════════════

const NOTICE_REASON = 'Please register the knowledge source that holds the team handbook and its runbooks.';
const noticeKey = (reason: string): string =>
  crypto.createHash('sha256').update(reason.normalize('NFC').replace(/\s+/gu, ' ').trim(), 'utf8').digest('hex');

async function fileNotice(who: Caller, reason: string): Promise<Filed> {
  return fileRest(who, { targetType: REGISTER, change: {}, reason });
}

async function noticeOk(who: Caller, reason: string = `${NOTICE_REASON} ${tag()}`): Promise<string> {
  const filed = await fileNotice(who, reason);
  if (!filed.ok) throw new Error(`expected the notice to file, got ${filed.code}: ${JSON.stringify(filed.body)}`);
  return filed.id;
}

async function registerCiting(admin: Caller, b: Bundle, fulfils: unknown): Promise<Answer & { tokenId: string }> {
  const token = await stepUpService.mint(admin.principalId, 'knowledge.source.register', b.sha, 'password');
  const answer = await call(admin, 'POST', '/knowledge-source-registrations', {
    bundle: b.bundle, confirmedFingerprint: display(b.sha), confirmation: 'checked', stepUpToken: token.token, fulfils,
  });
  return { ...answer, tokenId: token.tokenId };
}

describe('(N) a request for a new source (KA-4 part C): a notice keyed by its reason, closed as fulfilled by a citing registration', () => {
  it('N1: a notice files on the four planes with identical rows, keyed by sha256 of the normalised reason, and reads nothing', async () => {
    const reason = `${NOTICE_REASON} n1-${tag()}`;
    const restConn = await connectorOf('n1-rest', await makeAccount('user', 'n1-rest'));
    const mcpConn = await connectorOf('n1-mcp', await makeAccount('user', 'n1-mcp'));
    const cliConn = await connectorOf('n1-cli', await makeAccount('user', 'n1-cli'));
    const sessionPerson = await person('n1-session', 'user');
    const rest = await noticeOk(restConn, reason);
    const viaMcp = await mcp(mcpConn, 'relayhall_access_request', { action: 'file', kind: 'change', targetType: REGISTER, change: {}, reason });
    expect(viaMcp.isError ? viaMcp.text : 'ok').toBe('ok');
    const viaCli = await cli(cliConn.token!, ['access-request', 'file', '--kind', 'change', '--target-type', REGISTER, '--reason', reason]);
    expect({ code: viaCli.code, stderr: viaCli.stderr }).toEqual({ code: 0, stderr: '' });
    const session = await fileSession(sessionPerson, { targetType: REGISTER, change: {}, reason });
    if (!session.ok) throw new Error(`the session door refused: ${session.code}`);
    const ids = [rest, String(JSON.parse(viaMcp.text).approval.id), String(JSON.parse(viaCli.stdout).approval.id), session.id];
    const rows = await Promise.all(ids.map(async (id) => {
      const row = await approvalRow(id);
      const children = (await pool.query('SELECT object_id FROM approval_change_objects WHERE approval_id = $1', [id])).rows.map((c: any) => c.object_id);
      return { status: row.status, targetType: row.target_type, targetId: row.target_id, spec: row.change_spec, reason: row.reason, children };
    }));
    const key = noticeKey(reason);
    for (const row of rows) {
      expect(row).toEqual({
        status: 'pending', targetType: REGISTER, targetId: key, reason, children: [key],
        spec: { type: REGISTER, before: { registered: false }, requested: {} },
      });
    }
    // The preview computes no key and still offers the target.
    const preview = await call(restConn, 'GET', `/delegation/access-requests/preview?targetType=${REGISTER}`);
    expect(preview.json.requestable.map((entry: any) => entry.targetType)).toEqual([REGISTER]);
  });

  it('N2: a white-space or NFC variant from the same Account is CHANGE_PENDING naming her own request; another Account files its own', async () => {
    const base = `Please register the café handbook source for the platform team, n2-${tag()}.`;
    const variant = `  ${base.replace('café', 'café').replace(/ /g, '  \t').replace('handbook', 'handbook\n')}  `;
    expect(noticeKey(variant)).toBe(noticeKey(base));
    const filer = await connectorOf('n2', await makeAccount('user', 'n2'));
    const first = await noticeOk(filer, base);
    const again = await fileNotice(filer, variant);
    expect(again.ok ? 'filed' : [again.status, again.code, again.body.approvalId]).toEqual([409, 'CHANGE_PENDING', first]);
    // A sibling Connector of the same Account repeats onto the same pending request.
    const sibling = await connectorOf('n2-sibling', filer.accountId);
    const viaSibling = await fileNotice(sibling, base);
    expect(viaSibling.ok ? 'filed' : [viaSibling.code, viaSibling.body.approvalId]).toEqual(['CHANGE_PENDING', first]);
    // The same text from another Account never collides and says nothing about the first.
    const stranger = await connectorOf('n2-stranger', await makeAccount('user', 'n2-stranger'));
    const theirs = await noticeOk(stranger, base);
    expect(theirs).not.toBe(first);
    expect((await approvalRow(theirs)).target_id).toBe((await approvalRow(first)).target_id);
  });

  it('N3: several notices may be open, bounded by the shared quota: the sixth is REQUEST_QUOTA_EXCEEDED', async () => {
    const filer = await connectorOf('n3', await makeAccount('user', 'n3'));
    for (let i = 0; i < 5; i += 1) await noticeOk(filer, `${NOTICE_REASON} n3 number ${i} ${tag()}`);
    const sixth = await fileNotice(filer, `${NOTICE_REASON} n3 number six ${tag()}`);
    expect(sixth.ok ? 'filed' : [sixth.status, sixth.code]).toEqual([429, 'REQUEST_QUOTA_EXCEEDED']);
  });

  it('N4: approving a notice writes nothing, with no fingerprint asked and the step-up unspent; a self-filed one answers the same; a fingerprint sent is UNKNOWN_FIELD', async () => {
    const id = await noticeOk(await memberFiler());
    const approved = await decide(ADMIN, id, 'approve');
    expect([approved.status, approved.json?.code]).toEqual([422, 'APPROVAL_WRITES_NOTHING']);
    expect(await tokenConsumed(approved.tokenId)).toBe(false);
    expect((await approvalRow(id)).status).toBe('pending');
    const withPrint = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: typed(crypto.randomBytes(32).toString('hex')) });
    expect([withPrint.status, withPrint.json?.code]).toEqual([422, 'UNKNOWN_FIELD']);
    expect(await tokenConsumed(withPrint.tokenId)).toBe(false);
    // The administrator's own notice, filed by her own Connector: the same code, never SELF_DECISION_REFUSED.
    const own = await noticeOk(ADMIN_CONN);
    const ownApproved = await decide(ADMIN, own, 'approve');
    expect([ownApproved.status, ownApproved.json?.code]).toEqual([422, 'APPROVAL_WRITES_NOTHING']);
    expect(await tokenConsumed(ownApproved.tokenId)).toBe(false);
  });

  it('N5: deny (with its reason) and withdraw work as for any request; neither says fulfilled', async () => {
    const filer = await memberFiler();
    const denied = await noticeOk(filer);
    const answer = await decide(OPERATOR, denied, 'deny', { reason: 'we will not run that source here' });
    expect([answer.status, (await approvalRow(denied)).status, (await approvalRow(denied)).denial_reason])
      .toEqual([200, 'denied', 'we will not run that source here']);
    const withdrawn = await noticeOk(filer);
    const out = await call(filer, 'POST', `/delegation/access-requests/${withdrawn}/withdraw`, {});
    expect([out.status, (await approvalRow(withdrawn)).status, (await approvalRow(withdrawn)).lapse_reason]).toEqual([200, 'lapsed', 'WITHDRAWN']);
  });

  it('N6: a register change citing a notice, decided by an administrator, spends ONE step-up and closes the notice fulfilled, with the ledger and audit rows', async () => {
    const filer = await memberFiler();
    const notice = await noticeOk(filer);
    const b = bundleFor('n6');
    const preparer = await connectorOf('n6-preparer', await makeAccount('user', 'n6-preparer'));
    const real = await fileOk(preparer, { targetType: REGISTER, change: { bundle: b.bundle, fulfils: notice.toUpperCase() } });
    expect((await approvalRow(real)).change_spec.requested.fulfils).toBe(notice);
    const decided = await decide(OPERATOR, real, 'approve', { fingerprintConfirmation: checked(b.sha) });
    expect([decided.status, decided.json?.approval?.status]).toEqual([200, 'approved']);
    expect(await tokenConsumed(decided.tokenId)).toBe(true);
    expect(await stepUpsFor(OPERATOR.principalId, 'knowledge.source.register')).toBe(0);
    const realRow = await approvalRow(real);
    const serviceId = String(realRow.applied_effect.serviceId);
    expect(realRow.applied_effect.fulfils).toEqual({ approvalId: notice, closed: true });
    const row = await approvalRow(notice);
    expect([row.status, row.decided_by_principal_id, row.decider_standing, row.applied_at]).toEqual(['fulfilled', OPERATOR.principalId, 'administrator', null]);
    expect(row.applied_effect).toEqual({ fulfilledBy: { approvalId: real, serviceId, tokenId: decided.tokenId, method: 'password' } });
    const events = (await pool.query(`SELECT action, metadata FROM approval_events WHERE approval_id = $1 ORDER BY occurred_at, id`, [notice])).rows;
    expect(events.map((e: any) => e.action)).toEqual(['approval.requested', 'approval.fulfilled']);
    expect(events[1].metadata.fulfilledBy).toEqual(row.applied_effect.fulfilledBy);
    const audit = (await pool.query(`SELECT metadata FROM audit_events WHERE action = 'approval.decide' AND outcome = 'success' AND resource_id = $1`, [notice])).rows;
    expect(audit.map((a: any) => a.metadata.decision)).toEqual(['fulfilled']);
    const registerAudit = (await pool.query(`SELECT metadata FROM audit_events WHERE action = 'knowledge.source.register' AND outcome = 'success' AND resource_id = $1`, [serviceId])).rows;
    expect(registerAudit.map((a: any) => a.metadata.fulfils)).toEqual([{ approvalId: notice, closed: true }]);
  });

  it('N7: the direct registration citing a notice closes it the same way, with its own step-up as the evidence', async () => {
    const notice = await noticeOk(await memberFiler());
    const b = bundleFor('n7');
    const answer = await registerCiting(ADMIN, b, notice);
    expect([answer.status, answer.json?.fulfils]).toEqual([201, { approvalId: notice, closed: true }]);
    const row = await approvalRow(notice);
    expect([row.status, row.decided_by_principal_id, row.decider_standing]).toEqual(['fulfilled', ADMIN.principalId, 'root']);
    expect(row.applied_effect).toEqual({ fulfilledBy: {
      approvalId: null, serviceId: String(answer.json.registration.service.id), tokenId: answer.tokenId, method: 'password' } });
    expect(await tokenConsumed(answer.tokenId)).toBe(true);
    // A second registration citing it records closed: false, APPROVAL_NOT_PENDING.
    const second = await registerCiting(ADMIN, bundleFor('n7-second'), notice);
    expect([second.status, second.json?.fulfils]).toEqual([201, { approvalId: notice, closed: false, code: 'APPROVAL_NOT_PENDING' }]);
  });

  it('N8: citing a denied, withdrawn, expired, non-notice or absent id still registers and records closed: false; filing a citation reads nothing', async () => {
    const filer = await memberFiler();
    const denied = await noticeOk(filer);
    await decide(OPERATOR, denied, 'deny', { reason: 'not now' });
    const withdrawn = await noticeOk(filer);
    await call(filer, 'POST', `/delegation/access-requests/${withdrawn}/withdraw`, {});
    const expired = await noticeOk(filer);
    await pool.query("UPDATE approvals SET pending_expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [expired]);
    const nonNotice = await fileOk(await memberFiler(), { targetType: REGISTER, change: { bundle: bundleFor('n8-real').bundle } });
    const absent = crypto.randomUUID();
    const cases: Array<[string, string]> = [
      [denied, 'APPROVAL_NOT_PENDING'], [withdrawn, 'APPROVAL_NOT_PENDING'], [expired, 'PENDING_EXPIRED'],
      [nonNotice, 'TARGET_NOT_FOUND'], [absent, 'TARGET_NOT_FOUND'],
    ];
    for (const [id, code] of cases) {
      const answer = await registerCiting(ADMIN, bundleFor('n8'), id);
      expect({ code, status: answer.status, fulfils: answer.json?.fulfils }).toEqual({ code, status: 201, fulfils: { approvalId: id, closed: false, code } });
    }
    expect((await approvalRow(expired)).status).toBe('pending');
    expect((await approvalRow(nonNotice)).status).toBe('pending');
    // A malformed citation is refused by name on both doors, before anything is written.
    const badDirect = await registerCiting(ADMIN, bundleFor('n8-bad'), 'not-a-uuid');
    expect([badDirect.status, badDirect.json?.code, await tokenConsumed(badDirect.tokenId)]).toEqual([422, 'REGISTRATION_BUNDLE_INVALID', false]);
    const badFiling = await fileRest(await memberFiler(), { targetType: REGISTER, change: { bundle: bundleFor('n8-bad2').bundle, fulfils: 42 } });
    expect(badFiling.ok ? 'filed' : [badFiling.status, badFiling.code, badFiling.body.field]).toEqual([422, 'INVALID_ACCESS_REQUEST', 'fulfils']);
    // Only the EMPTY change is a request for a new source: a slug or a citation alone, without a bundle, is refused by name.
    const bareFiler = await memberFiler();
    const malformed = await fileRest(bareFiler, { targetType: REGISTER, change: { bundle: bundleFor('n8-bad3').bundle, fulfils: 'not-a-request-id' } });
    expect(malformed.ok ? 'filed' : [malformed.status, malformed.code, malformed.body.field]).toEqual([422, 'INVALID_ACCESS_REQUEST', 'fulfils']);
    for (const change of [{ slug: `n8-slug-${tag()}` }, { fulfils: crypto.randomUUID() }]) {
      const bare = await fileRest(bareFiler, { targetType: REGISTER, change, reason: `${NOTICE_REASON} ${tag()}` });
      expect({ change, answer: bare.ok ? 'filed' : [bare.status, bare.code] }).toEqual({ change, answer: [422, 'INVALID_ACCESS_REQUEST'] });
    }
    // Filing answers alike for an existing and an absent notice id.
    const preparer = await memberFiler();
    const shapes = [];
    for (const fulfils of [await noticeOk(await memberFiler()), crypto.randomUUID()]) {
      const answered = await call(preparer, 'POST', '/delegation/access-requests', {
        kind: 'change', reason: REASON, targetType: REGISTER, change: { bundle: bundleFor('n8-cite').bundle, fulfils } });
      shapes.push({ status: answered.status, keys: Object.keys(answered.json.approval).sort(), state: answered.json.approval.status });
    }
    expect(shapes[1]).toEqual(shapes[0]);
    expect(shapes[0].status).toBe(202);
    // `fulfils` is not a narrowing: the decider cannot edit it.
    const cited = await fileOk(await memberFiler(), { targetType: REGISTER, change: { bundle: bundleFor('n8-edit').bundle, fulfils: absent } });
    const edited = await decide(OPERATOR, cited, 'approve', { editedChange: { fulfils: crypto.randomUUID() }, fingerprintConfirmation: checked((await approvalRow(cited)).target_id) });
    expect([edited.status, edited.json?.code]).toEqual([422, 'EDIT_ONLY_NARROWS']);
  });

  it('N9: a direct registration on the break-glass session registers but does not close the notice (DECIDER_SESSION_KIND)', async () => {
    const notice = await noticeOk(await memberFiler());
    const glass = await breakGlass();
    const b = bundleFor('n9');
    const answer = await registerCiting(glass, b, notice);
    expect([answer.status, answer.json?.fulfils]).toEqual([201, { approvalId: notice, closed: false, code: 'DECIDER_SESSION_KIND' }]);
    expect((await approvalRow(notice)).status).toBe('pending');
  });

  it('N10: the filer reads fulfilled and its time on every plane, never the decider, the real request or the step-up, and the Service only inside her own set', async () => {
    // A filer whose usable set holds nothing, on the bearer door (REST, MCP, CLI).
    const filer = await memberFiler();
    const notice = await noticeOk(filer);
    const b = bundleFor('n10');
    const preparer = await memberFiler();
    const real = await fileOk(preparer, { targetType: REGISTER, change: { bundle: b.bundle, fulfils: notice } });
    const decided = await decide(OPERATOR, real, 'approve', { fingerprintConfirmation: checked(b.sha) });
    expect(decided.status).toBe(200);
    const serviceId = String((await approvalRow(real)).applied_effect.serviceId);
    const secrets = [real, decided.tokenId, OPERATOR.principalId, serviceId];
    const rest = await call(filer, 'GET', `/delegation/access-requests/${notice}`);
    expect([rest.status, rest.json.approval.status, typeof rest.json.approval.decidedAt, rest.json.approval.applied]).toEqual([200, 'fulfilled', 'string', { fulfilledBy: {} }]);
    const listed = await call(filer, 'GET', '/delegation/access-requests?status=fulfilled');
    expect(listed.json.approvals.map((a: any) => a.id)).toEqual([notice]);
    const viaMcp = await mcp(filer, 'relayhall_access_request', { action: 'status', approvalId: notice });
    expect(viaMcp.isError ? viaMcp.text : JSON.parse(viaMcp.text).approval.status).toBe('fulfilled');
    const viaCli = await cli(filer.token!, ['access-request', 'status', '--approval', notice]);
    expect({ code: viaCli.code, status: JSON.parse(viaCli.stdout).approval.status }).toEqual({ code: 0, status: 'fulfilled' });
    for (const text of [rest.text, listed.text, viaMcp.text, viaCli.stdout]) {
      for (const secret of secrets) expect({ leaked: text.toLowerCase().includes(secret.toLowerCase()) }).toEqual({ leaked: false });
    }
    // The service's own requester shapes withhold the link even before a route names the Service (defence in depth).
    const { appliedEffectForRequester, changeRequesterView } = require('../services/ChangeRequestService');
    const stored = (await approvalRow(notice)).applied_effect;
    expect(appliedEffectForRequester(stored)).toEqual({ fulfilledBy: {} });
    expect(appliedEffectForRequester({ serviceId })).toEqual({ serviceId });
    const { mapChangeFields } = require('../services/ChangeRequestService');
    expect(JSON.stringify(changeRequesterView(mapChangeFields(await approvalRow(notice)))).includes(real)).toBe(false);
    // A person filing on the session door whose own set holds the Service reads its id and name; one whose set does not, nothing.
    const insiderId = await makeAccount('user', 'n10-insider');
    const insider = await sessionFor('n10-insider', insiderId);
    const outsider = await person('n10-outsider', 'user');
    const insiderNotice = await fileSession(insider, { targetType: REGISTER, change: {}, reason: `${NOTICE_REASON} insider ${tag()}` });
    const outsiderNotice = await fileSession(outsider, { targetType: REGISTER, change: {}, reason: `${NOTICE_REASON} outsider ${tag()}` });
    if (!insiderNotice.ok || !outsiderNotice.ok) throw new Error('the session door refused a notice');
    const b2 = bundleFor('n10-insider');
    const registered = await registerCiting(ADMIN, b2, insiderNotice.id);
    expect(registered.json?.fulfils).toEqual({ approvalId: insiderNotice.id, closed: true });
    const insiderService = String(registered.json.registration.service.id);
    await registerCiting(ADMIN, bundleFor('n10-outsider'), outsiderNotice.id);
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, expires_at)
       VALUES ('principal', $1, 'service', $2, 'read', now() + interval '30 days')`, [insiderId, insiderService]);
    const profile = String((await pool.query('INSERT INTO access_profiles (name, description) VALUES ($1, $2) RETURNING id', [`n10-${tag()}`, 'n10'])).rows[0].id);
    const version = String((await pool.query('INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id', [profile])).rows[0].id);
    await pool.query(`INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs) VALUES ($1, 'service', 'exact', $2::uuid[], ARRAY['read']::text[])`, [version, [insiderService]]);
    await pool.query('UPDATE access_profiles SET published_version_id = $1 WHERE id = $2', [version, profile]);
    await pool.query(`INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'principal', $2)`, [profile, insiderId]);
    const usable = await call(insider, 'GET', '/knowledge-sources');
    expect(usable.json.sources.map((s: any) => s.id)).toContain(insiderService);
    const insiderRead = await call(insider, 'GET', `/approvals/${insiderNotice.id}`);
    expect([insiderRead.json.approval.status, insiderRead.json.approval.change.appliedEffect, insiderRead.json.approval.decidedByPrincipalId])
      .toEqual(['fulfilled', { fulfilledBy: { serviceId: insiderService, name: 'KA2 n10-insider' } }, null]);
    const outsiderRead = await call(outsider, 'GET', `/approvals/${outsiderNotice.id}`);
    expect([outsiderRead.json.approval.status, outsiderRead.json.approval.change.appliedEffect]).toEqual(['fulfilled', { fulfilledBy: {} }]);
    expect(outsiderRead.text.includes(ADMIN.principalId)).toBe(false);
    const hub = await call(outsider, 'GET', '/approvals?view=hub&status=all&kind=change');
    const item = hub.json.approvals.find((a: any) => a.id === outsiderNotice.id);
    expect([item.status, item.change.appliedEffect]).toEqual(['fulfilled', { fulfilledBy: {} }]);
  });
});
