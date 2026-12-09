/**
 * KA-3 (the knowledge-source administration amendment, ratified by owner
 * ruling E612, sections 4.2-4.3, B1, K-C6 and section 9 row KA-3): a knowledge
 * Service's owner-plane configuration is PREPARED as a change request
 * (`knowledge.source_configuration`) on every plane and DECIDED by a ROOT
 * session only, with one step-up, over a REAL PostgreSQL, the PRODUCTION
 * routers, the real MCP ingress and the `relayhall` CLI as a separate process.
 *
 *   (M) migration 179: replays cleanly; the CHECK is 178's (the repository
 *       targets included) with exactly the one type appended; the live
 *       vocabulary equals CHANGE_TARGET_TYPES; the upgrade from 178's
 *       vocabulary applies over a row of every type 178 admitted.
 *   (F) filing: an Agent prepares; filing changes nothing and reads no
 *       owner-plane value; a secret value is refused; every field carries its
 *       before value; a Service that is no knowledge source keeps the OUT rule;
 *       an unreadable Service answers as an absent one.
 *   (D) deciding: an operator administrator sees the item and is refused, her
 *       own filing included (the self-approval lift never opens a root-only
 *       target); root decides with one step-up and the act runs as root with
 *       the decision's ledger on its audit row; a stale before value lapses it;
 *       DECIDER_CEILING_EXCEEDED is never reached by a root decider, and the
 *       apply refuses it to a session without root; a bearer and the
 *       break-glass session are refused; nothing is edited; an executor
 *       refusal rolls back and stays pending.
 *   (P) parity per plane (E537): the same filing stores the same change on
 *       MCP, REST, the CLI and the session door, and each refuses a secret
 *       alike; deciding is the dashboard's alone (stated omission).
 *
 * DESTRUCTIVE: writes principals, services, grants, approvals, step-up tokens
 * and audit rows. It refuses any deployment database and any non-local host,
 * and FAILS — never skips — without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { replayInRolledBackTransaction, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: knowledge-source configuration requests are measured on stored approval, '
    + 'service, step-up and audit rows, so this suite never skips. Load database/init.sql into a disposable database, run '
    + 'npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The knowledge-source configuration suite refuses a non-disposable database target');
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
const { CHANGE_TARGET_TYPES, ROOT_SESSION_ONLY_TARGETS, STORED_SESSION_TARGETS } = require('../utils/changeTargets');
const { applyConfigurationTarget } = require('../services/KnowledgeSourceChangeTargets');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(300_000);

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const FILE_178 = path.join(MIGRATIONS, '178_knowledge_repositories.sql');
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
const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const CONFIGURATION = 'knowledge.source_configuration';
const REASON = 'Knowledge-source drill: this source should answer under the new channel credential reference.';
const SYSTEM_ACTOR = { handle: 'ka3-suite', authMethod: 'system' as const };
const CREDENTIAL_ENV = 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS';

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

async function makeAccount(role: string, label: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`ka3-${label}-${tag()}`, role]);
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
  const issued = await principalService.issueCredential({ principalId, scopes, label: `ka3-${tag()}`, transport: 'any' }, SYSTEM_ACTOR);
  return { label, principalId, accountId, credentialId: String(issued.credentialId), token: issued.fullKey,
    headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

const FILER_SCOPES = ['principals:read', 'tasks:read', 'services:read'];

async function connectorOf(label: string, accountId: string, scopes: string[] = FILER_SCOPES): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'knowledge-source configuration drill connector', $3::jsonb) RETURNING id`,
    [`ka3-${label}-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  return credentialOf(label, accountId, String(created.rows[0].id), scopes);
}

/** An Agent bound to a fresh open Task, under a Connector of `accountId`. */
async function agentOf(label: string, accountId: string): Promise<Caller> {
  const parent = await connectorOf(`${label}-parent`, accountId);
  const task = await pool.query(`INSERT INTO tasks (title, status) VALUES ($1, 'todo') RETURNING id`, [`ka3-agent-task-${tag()}`]);
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`ka3-${label}-${tag()}`, parent.principalId, String(task.rows[0].id), JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  return credentialOf(label, accountId, String(created.rows[0].id), FILER_SCOPES);
}

/** The break-glass dashboard token of an orchestrator Account (authMethod dashboard_jwt): root, but no stored session. */
async function breakGlass(): Promise<Caller> {
  const handle = `ka3-breakglass-${tag()}`;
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

const DESCRIPTOR = { knowledgeSource: { protocol_version: 2, compartment_mode: 'dynamic-opaque', contentKinds: ['docs'], categories: ['drill:note'], compartments: [] } };
const REF_BEFORE = 'ka3-drill/core';

/** A knowledge Service set up by hand: a query endpoint, a channel credential reference, a v2 knowledgeSource descriptor. */
async function knowledgeService(label: string): Promise<string> {
  const slug = `ka3-${label}-${tag()}`;
  const row = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode, knowledge_query_endpoint,
                           knowledge_claims_mode, knowledge_subject_mode, knowledge_core_credential_ref)
     VALUES ($1, $2, '', 'service', 'published', 'direct', 'https://source.invalid/knowledge/search',
             'asserted', 'direct', $3) RETURNING id`,
    [slug, `KA3 ${label}`, REF_BEFORE]);
  const id = String(row.rows[0].id);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2::jsonb, $3)`,
    [id, JSON.stringify(DESCRIPTOR), 'c'.repeat(64)]);
  await pool.query(`UPDATE services SET current_descriptor_version = 1 WHERE id = $1`, [id]);
  return id;
}

async function plainService(label: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO services (slug, name, description, kind, status) VALUES ($1, $2, '', 'service', 'published') RETURNING id`,
    [`ka3-plain-${label}-${tag()}`, `KA3 plain ${label}`])).rows[0].id);
}

async function serviceRow(id: string): Promise<any> {
  return (await pool.query('SELECT * FROM services WHERE id = $1', [id])).rows[0];
}

/** A change that moves the subject mode and the credential reference, with their current values as before. */
const subjectAndRef = (refAfter: string) => ({
  before: { knowledgeSubjectMode: 'direct', knowledgeCoreCredentialRef: REF_BEFORE },
  after: { knowledgeSubjectMode: 'pairwise', knowledgeCoreCredentialRef: refAfter },
});

type Filed = { ok: true; id: string } | { ok: false; status: number; code: string; body: any };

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

async function hubItem(who: Caller, id: string): Promise<any> {
  const hub = await call(who, 'GET', '/approvals?view=hub');
  expect(hub.status).toBe(200);
  return (hub.json.approvals as any[]).find((entry) => entry.id === id);
}

async function grantServiceRead(admin: Caller, accountId: string, serviceId: string): Promise<void> {
  const granted = await call(admin, 'POST', '/grants', { granteeType: 'principal', granteeId: accountId, resourceType: 'service', resourceId: serviceId, verb: 'read' });
  expect(granted.status).toBe(201);
}

let ADMIN: Caller;      // role admin: a root session
let OPERATOR: Caller;   // role operator: an administrator session that is not root
let MEMBER: Caller;     // an ordinary user session
let MEMBER_AGENT: Caller;

beforeAll(async () => {
  const probeDb = await pool.query('SELECT current_database() AS db');
  expect(String(probeDb.rows[0].db)).toBe(TEST_DB_NAME);
  cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ka3-cli-'));
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ADMIN = await person('admin', 'admin');
  OPERATOR = await person('operator', 'operator');
  MEMBER = await person('member', 'user');
  MEMBER_AGENT = await agentOf('member-agent', MEMBER.principalId);
});

afterAll(async () => {
  delete process.env[CREDENTIAL_ENV];
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (cliHome) fs.rmSync(cliHome, { recursive: true, force: true });
  await pool.end();
});

// ═════════════════════════════ (M) migration 179 ═════════════════════════════

/** The IN list of approvals_target_type_check as a migration file writes it. */
function vocabularyOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const start = text.indexOf('ADD CONSTRAINT approvals_target_type_check');
  if (start < 0) throw new Error(`approvals_target_type_check is not in ${path.basename(file)}`);
  return [...text.slice(start, text.indexOf('));', start)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
}

describe('(M) migration 179', () => {
  it('M179-1: re-applies twice in a rolled-back transaction and changes nothing', async () => {
    const sql = fs.readFileSync(FILE_179, 'utf8');
    await replayInRolledBackTransaction(pool, 'the replay of migration 179', async (client) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_179));
      await client.query(sql);
      await client.query(sql);
    });
  });

  it("M179-2: its CHECK is 178's, in 178's order, with exactly knowledge.source_configuration appended; one statement pair, nothing else", () => {
    expect(vocabularyOf(FILE_179)).toEqual([...vocabularyOf(FILE_178), CONFIGURATION]);
    // Not vacuous: 178's list carries the three repository targets, so 179 keeps them.
    expect(vocabularyOf(FILE_179)).toEqual(expect.arrayContaining(['knowledge.repository_attach', 'knowledge.repository_unregister', 'knowledge.repository_erase']));
    expect(vocabularyOf(FILE_179)).toHaveLength(38);
    const statements = fs.readFileSync(FILE_179, 'utf8').split('\n').filter((line) => /^(ALTER|CREATE|DROP|UPDATE|INSERT|DELETE)\b/.test(line));
    expect(statements).toEqual([
      'ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_target_type_check;',
      'ALTER TABLE approvals ADD CONSTRAINT approvals_target_type_check',
    ]);
  });

  it('M179-3: the live CHECK admits exactly CHANGE_TARGET_TYPES, the vocabulary the service files', async () => {
    const def = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approvals_target_type_check' AND conrelid = 'approvals'::regclass`))
      .rows[0].def);
    const live = [...def.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1]);
    expect(live).toEqual([...CHANGE_TARGET_TYPES]);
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
  });

  it("M179-4: the upgrade from 178's vocabulary applies over a row of every type it admitted; the new type is refused before it and admitted after", async () => {
    const requester = await makeAccount('user', 'm179');
    const probe = async (client: any, targetType: string): Promise<string | null> => {
      await client.query('SAVEPOINT probe');
      try {
        await client.query(
          `INSERT INTO approvals (kind, status, requester_principal_id, session_evidence, requested_scopes, pending_expires_at,
             target_type, target_id, change_spec, reason)
           VALUES ('change', 'pending', $1, '{}'::jsonb, '[]'::jsonb, NOW() + INTERVAL '1 day', $2, 'probe', '{}'::jsonb, $3)`,
          [requester, targetType, REASON]);
        return null;
      } catch (e: any) {
        return String(e?.code);
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT probe');
      }
    };
    const insert = async (client: any, targetType: string): Promise<void> => {
      const id = String((await client.query(
        `INSERT INTO approvals (kind, status, requester_principal_id, session_evidence, requested_scopes, pending_expires_at,
           target_type, target_id, change_spec, reason)
         VALUES ('change', 'pending', $1, '{}'::jsonb, '[]'::jsonb, NOW() + INTERVAL '1 day', $2, $3, '{}'::jsonb, $4) RETURNING id`,
        [requester, targetType, `upgrade-${targetType}`, REASON])).rows[0].id);
      await client.query(
        `INSERT INTO approval_change_objects (approval_id, ordinal, target_type, object_id, requester_account_id) VALUES ($1, 0, $2, $3, $4)`,
        [id, targetType, `upgrade-${targetType}`, requester]);
    };
    await replayInRolledBackTransaction(pool, 'the upgrade from 178 to 179', async (client) => {
      // Down to 178's vocabulary: the rows only 179 admits are set aside inside this transaction, then up.
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_178));
      await client.query(fs.readFileSync(FILE_178, 'utf8'));
      expect(await probe(client, CONFIGURATION)).toBe('23514');
      // A row of EVERY type 178 admits, the three repository targets included, stands when 179 is applied over it.
      const admitted178 = vocabularyOf(FILE_178);
      expect(admitted178).toHaveLength(37);
      for (const type of admitted178) await insert(client, type);
      // Every deferred check on the rows runs now, so the ALTER below meets settled rows.
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      await client.query(fs.readFileSync(FILE_179, 'utf8'));
      // Back to the deferred checks the single-row probes below are written for.
      await client.query('SET CONSTRAINTS ALL DEFERRED');
      const kept = (await client.query(
        `SELECT DISTINCT target_type FROM approvals WHERE target_id LIKE 'upgrade-%' AND target_type = ANY($1::text[]) ORDER BY 1`, [admitted178])).rows
        .map((row: any) => String(row.target_type));
      expect(kept).toEqual([...admitted178].sort());
      for (const type of ['knowledge.repository_attach', 'knowledge.repository_unregister', 'knowledge.repository_erase']) {
        expect(await probe(client, type)).toBeNull();
      }
      expect(await probe(client, CONFIGURATION)).toBeNull();
      expect(await probe(client, 'knowledge.source_certificate')).toBeNull();
      expect(await probe(client, 'grant.rows')).toBeNull();
      expect(await probe(client, 'service.owner_plane')).toBe('23514');
    });
  });
});

// ═════════════════════════════ (F) filing ═════════════════════════════

describe('(F) filing: anyone the door admits prepares; filing changes nothing and reads no owner-plane value', () => {
  it('F1: an Agent prepares a configuration change; nothing changes; the pending key is the Service; a repeat is CHANGE_PENDING', async () => {
    const serviceId = await knowledgeService('f1');
    await grantServiceRead(ADMIN, MEMBER.principalId, serviceId);
    const before = await serviceRow(serviceId);
    const id = await fileOk(MEMBER_AGENT, { targetType: CONFIGURATION, targetId: serviceId, change: subjectAndRef('ka3-drill/next') });
    const row = await approvalRow(id);
    expect([row.kind, row.status, row.target_type, row.target_id, row.target_objects, row.grantee_principal_id])
      .toEqual(['change', 'pending', CONFIGURATION, serviceId, null, null]);
    expect(row.change_spec.before).toEqual({ knowledgeCoreCredentialRef: REF_BEFORE, knowledgeSubjectMode: 'direct' });
    expect(row.change_spec.requested).toEqual({ knowledgeCoreCredentialRef: 'ka3-drill/next', knowledgeSubjectMode: 'pairwise' });
    expect(row.change_spec.facts).toEqual({
      serviceId, slug: before.slug, name: before.name, fields: ['knowledgeCoreCredentialRef', 'knowledgeSubjectMode'],
      credentialReferences: [REF_BEFORE, 'ka3-drill/next'],
    });
    // Nothing about whether a reference resolves is stored on the request.
    expect(JSON.stringify(row.change_spec)).not.toContain('resolves');
    const after = await serviceRow(serviceId);
    expect([after.revision, after.knowledge_subject_mode, after.knowledge_core_credential_ref]).toEqual([before.revision, 'direct', REF_BEFORE]);
    const children = (await pool.query('SELECT object_id FROM approval_change_objects WHERE approval_id = $1', [id])).rows;
    expect(children.map((c: any) => c.object_id)).toEqual([serviceId]);
    const again = await fileRest(MEMBER_AGENT, { targetType: CONFIGURATION, targetId: serviceId, change: subjectAndRef('ka3-drill/other') });
    expect(again.ok ? 'filed' : [again.status, again.code, again.body.approvalId]).toEqual([409, 'CHANGE_PENDING', id]);
  });

  it('F2: a secret value is refused SECRET_VALUE_REFUSED wherever it is named, and nothing is written', async () => {
    const serviceId = await knowledgeService('f2');
    const filer = await connectorOf('f2', MEMBER.principalId);
    const count = async (): Promise<number> => (await pool.query('SELECT COUNT(*)::int AS n FROM approvals WHERE target_id = $1', [serviceId])).rows[0].n;
    const secretAfter = `ka3-after-${crypto.randomBytes(12).toString('hex')}`;
    const secretBefore = `ka3-before-${crypto.randomBytes(12).toString('hex')}`;
    const secretTop = `ka3-top-${crypto.randomBytes(12).toString('hex')}`;
    const endpointUser = `drilluser-${crypto.randomBytes(4).toString('hex')}`;
    const endpointSecret = `ka3-url-${crypto.randomBytes(8).toString('hex')}`;
    const cases: Array<{ change: Record<string, unknown>; noEchoSentinels: string[] }> = [
      { change: { before: { deliverySecret: null }, after: { deliverySecret: secretAfter } }, noEchoSentinels: [secretAfter] },
      { change: { before: { knowledgeSubjectMode: 'direct', deliverySecret: secretBefore }, after: { knowledgeSubjectMode: 'pairwise' } }, noEchoSentinels: [secretBefore] },
      { change: { before: { knowledgeSubjectMode: 'direct' }, after: { knowledgeSubjectMode: 'pairwise' }, deliverySecret: secretTop }, noEchoSentinels: [secretTop] },
      {
        change: {
          before: { knowledgeQueryEndpoint: 'https://source.invalid/knowledge/search' },
          after: { knowledgeQueryEndpoint: `https://${endpointUser}:${endpointSecret}@source.invalid/knowledge/search` },
        },
        noEchoSentinels: [endpointUser, endpointSecret, `${endpointUser}:${endpointSecret}`],
      },
    ];
    for (const { change, noEchoSentinels } of cases) {
      const refused = await fileRest(filer, { targetType: CONFIGURATION, targetId: serviceId, change });
      expect(refused.ok ? 'filed' : [refused.status, refused.code]).toEqual([422, 'SECRET_VALUE_REFUSED']);
      // The refusal never echoes any refused secret value or embedded URL userinfo.
      if (!refused.ok) {
        const serialized = JSON.stringify(refused.body);
        for (const sentinel of noEchoSentinels) {
          expect(serialized).not.toContain(sentinel);
        }
      }
    }
    expect(await count()).toBe(0);
  });

  it('F3: every changed field carries its before value; unknown fields, an unchanged change and a non-knowledge Service are refused by name', async () => {
    const serviceId = await knowledgeService('f3');
    const plain = await plainService('f3');
    const filer = await connectorOf('f3', MEMBER.principalId);
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ after: { knowledgeSubjectMode: 'pairwise' } }, serviceId, 'INVALID_ACCESS_REQUEST'],
      [{ before: {}, after: { knowledgeSubjectMode: 'pairwise' } }, serviceId, 'INVALID_ACCESS_REQUEST'],
      [{ before: { knowledgeSubjectMode: 'direct', knowledgeClaimsMode: 'asserted' }, after: { knowledgeSubjectMode: 'pairwise' } }, serviceId, 'INVALID_ACCESS_REQUEST'],
      [{ before: { runtimeMode: 'direct' }, after: { runtimeMode: 'brokered' } }, serviceId, 'INVALID_ACCESS_REQUEST'],
      [{ before: { knowledgeSubjectMode: 'direct' }, after: { knowledgeSubjectMode: 'direct' } }, serviceId, 'EDIT_NO_CHANGE'],
      [{ before: { knowledgeSubjectMode: 'direct' }, after: { knowledgeSubjectMode: 'sideways' } }, serviceId, 'INVALID_KNOWLEDGE_VALUE'],
      [{ before: {}, after: {} }, serviceId, 'INVALID_ACCESS_REQUEST'],
      [{ before: { knowledgeSubjectMode: 'direct' }, after: { knowledgeSubjectMode: 'pairwise' } }, plain, 'TARGET_NOT_REQUESTABLE'],
    ];
    for (const [change, target, code] of cases) {
      const refused = await fileRest(filer, { targetType: CONFIGURATION, targetId: target, change });
      expect({ change, got: refused.ok ? 'filed' : refused.code }).toEqual({ change, got: code });
    }
    const out = await fileRest(filer, { targetType: 'service.owner_plane', targetId: serviceId, change: subjectAndRef('ka3-drill/x') });
    expect(out.ok ? 'filed' : out.code).toBe('TARGET_NOT_REQUESTABLE');
    const boardRow = await pool.query(`SELECT id FROM services WHERE slug = 'board'`);
    if (boardRow.rows[0]) {
      const onBoard = await fileRest(filer, { targetType: CONFIGURATION, targetId: String(boardRow.rows[0].id), change: subjectAndRef('ka3-drill/board') });
      expect(onBoard.ok ? 'filed' : onBoard.code).toBe('TARGET_NOT_REQUESTABLE');
    }
    const noTarget = await fileRest(filer, { targetType: CONFIGURATION, change: subjectAndRef('ka3-drill/x') });
    expect(noTarget.ok ? 'filed' : noTarget.code).toBe('INVALID_ACCESS_REQUEST');
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM approvals WHERE target_id = ANY($1::text[])', [[serviceId, plain]])).rows[0].n).toBe(0);
  });

  it('F4: a Service the filer cannot read answers exactly as an absent one', async () => {
    const serviceId = await knowledgeService('f4');
    const blind = await connectorOf('f4-blind', MEMBER.principalId);
    await pool.query('UPDATE principals SET own_expression = $2::jsonb WHERE id = $1', [blind.principalId, JSON.stringify({ scopes: 'parent', objects: [] })]);
    principalService.invalidatePrincipals([blind.principalId]);
    const change = subjectAndRef('ka3-drill/x');
    const unreadable = await fileRest(blind, { targetType: CONFIGURATION, targetId: serviceId, change });
    const absent = await fileRest(blind, { targetType: CONFIGURATION, targetId: crypto.randomUUID(), change });
    expect(unreadable.ok || absent.ok).toBe(false);
    if (!unreadable.ok && !absent.ok) {
      expect([unreadable.status, unreadable.code]).toEqual([404, 'TARGET_NOT_FOUND']);
      expect(unreadable.body).toEqual(absent.body);
    }
  });
});

// ═════════════════════════════ (D) deciding ═════════════════════════════

describe('(D) deciding: a root session only, one step-up, applied as filed', () => {
  it('D1: an operator administrator sees the item and is refused, before the step-up is spent; her own filing too', async () => {
    expect(ROOT_SESSION_ONLY_TARGETS).toContain(CONFIGURATION);
    const serviceId = await knowledgeService('d1');
    const id = await fileOk(await connectorOf('d1', MEMBER.principalId),
      { targetType: CONFIGURATION, targetId: serviceId, change: subjectAndRef('ka3-drill/d1') });
    const item = await hubItem(OPERATOR, id);
    expect([item?.view, item?.decidable, item?.decisionRefusal?.code]).toEqual(['decider', false, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    expect(item?.deciders?.rule).toBe('A root session, with step-up. No administrator or owner decides this change.');
    const refused = await decide(OPERATOR, id, 'approve');
    expect([refused.status, refused.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    expect(await tokenConsumed(refused.tokenId)).toBe(false);
    expect((await approvalRow(id)).status).toBe('pending');
    expect((await serviceRow(serviceId)).knowledge_subject_mode).toBe('direct');
    // A deny is a decision too: refused alike.
    const deny = await decide(OPERATOR, id, 'deny', { reason: 'not mine to decide' });
    expect([deny.status, deny.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    // Administrator self-approval (E626-E628) lifts self-decision cases, never the standing: her own filing stays root's.
    const own = await fileSession(OPERATOR, { targetType: CONFIGURATION, targetId: await knowledgeService('d1-own'), change: subjectAndRef('ka3-drill/d1-own') });
    if (!own.ok) throw new Error(`the operator's own filing was refused: ${own.code}`);
    const ownRefused = await decide(OPERATOR, own.id, 'approve');
    expect([ownRefused.status, ownRefused.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    expect(await tokenConsumed(ownRefused.tokenId)).toBe(false);
    expect((await approvalRow(own.id)).status).toBe('pending');
  });

  it('D2: root decides with one step-up: the owner-plane act runs as root, its audit row carries the decision, and the ceiling is never reached', async () => {
    const serviceId = await knowledgeService('d2');
    await grantServiceRead(ADMIN, MEMBER.principalId, serviceId);
    process.env[CREDENTIAL_ENV] = JSON.stringify({ 'ka3-drill/d2': { bearer: crypto.randomBytes(16).toString('hex') } });
    try {
      const id = await fileOk(MEMBER_AGENT, { targetType: CONFIGURATION, targetId: serviceId, change: subjectAndRef('ka3-drill/d2') });
      const item = await hubItem(ADMIN, id);
      expect([item?.view, item?.decidable, item?.decisionRefusal, item?.fingerprintConfirmation]).toEqual(['decider', true, null, undefined]);
      // Reference NAMES and whether each resolves, read for the decider now; never a value.
      expect(item?.credentialReferences).toEqual([
        { side: 'before', name: REF_BEFORE, resolves: false }, { side: 'after', name: 'ka3-drill/d2', resolves: true },
      ]);
      expect(JSON.stringify(item)).not.toContain(JSON.parse(String(process.env[CREDENTIAL_ENV]))['ka3-drill/d2'].bearer);
      // The requester's own view carries no resolves.
      const mine = await call(MEMBER_AGENT, 'GET', `/delegation/access-requests/${id}`);
      expect(JSON.stringify(mine.json ?? {})).not.toContain('resolves');

      const approved = await decide(ADMIN, id, 'approve');
      expect([approved.status, approved.json?.approval?.status]).toEqual([200, 'approved']);
      expect(await tokenConsumed(approved.tokenId)).toBe(true);
      const row = await approvalRow(id);
      expect([row.status, row.decider_standing, row.applied_at !== null]).toEqual(['approved', 'root', true]);
      expect(row.applied_effect).toEqual(expect.objectContaining({ serviceId, changedFields: ['knowledgeCoreCredentialRef', 'knowledgeSubjectMode'] }));
      const service = await serviceRow(serviceId);
      expect([service.knowledge_subject_mode, service.knowledge_core_credential_ref, String(service.updated_by_principal_id)])
        .toEqual(['pairwise', 'ka3-drill/d2', ADMIN.principalId]);
      const audit = (await pool.query(
        `SELECT actor_principal_id, metadata FROM audit_events WHERE action = 'subscription.configuration.update' AND resource_id = $1`, [serviceId])).rows;
      expect(audit).toHaveLength(1);
      expect(String(audit[0].actor_principal_id)).toBe(ADMIN.principalId);
      expect(audit[0].metadata).toEqual(expect.objectContaining({
        approvalId: id, kind: 'change', targetType: CONFIGURATION, stepUpTokenId: approved.tokenId, stepUpMethod: 'password',
      }));
      // DECIDER_CEILING_EXCEEDED is never reached by a root decider: no refusal of any kind was recorded for this item.
      const refusals = (await pool.query(
        `SELECT metadata->>'refusal' AS refusal FROM audit_events WHERE action = 'approval.decide' AND outcome = 'denied' AND resource_id = $1`, [id])).rows;
      expect(refusals).toEqual([]);
      expect(JSON.stringify(row)).not.toContain('DECIDER_CEILING_EXCEEDED');
      const repeat = await decide(ADMIN, id, 'approve');
      expect([repeat.status, repeat.json?.code]).toEqual([409, 'APPROVAL_NOT_PENDING']);

      // When another administrator files, root decides and applies strictly as the root decider (never the filer).
      const service2 = await knowledgeService('d2-op');
      const byOp = await fileSession(OPERATOR, { targetType: CONFIGURATION, targetId: service2, change: subjectAndRef('ka3-drill/d2') });
      if (!byOp.ok) throw new Error(`operator filing failed: ${byOp.code}`);
      const rootDecides = await decide(ADMIN, byOp.id, 'approve');
      expect([rootDecides.status, rootDecides.json?.approval?.status]).toEqual([200, 'approved']);
      const updated2 = await serviceRow(service2);
      expect(String(updated2.updated_by_principal_id)).toBe(ADMIN.principalId);
      expect(String(updated2.updated_by_principal_id)).not.toBe(OPERATOR.principalId);
      const audit2 = (await pool.query(
        `SELECT actor_principal_id FROM audit_events WHERE action = 'subscription.configuration.update' AND resource_id = $1`, [service2])).rows;
      expect(audit2).toHaveLength(1);
      expect(String(audit2[0].actor_principal_id)).toBe(ADMIN.principalId);
    } finally {
      delete process.env[CREDENTIAL_ENV];
    }
  });

  it('D3: the apply refuses DECIDER_CEILING_EXCEEDED to a session without root, and applies for one with it', async () => {
    const serviceId = await knowledgeService('d3');
    const evidence = { tokenId: crypto.randomUUID(), method: 'password', approvalId: crypto.randomUUID() };
    const actor = { principalId: ADMIN.principalId, handle: 'ka3-d3', authMethod: 'session' };
    const approved = { knowledgeSubjectMode: 'pairwise' };
    const attempt = async (deciderScopes: string[]): Promise<{ code: string | null; mode: string }> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        let code: string | null = null;
        try {
          await applyConfigurationTarget(client, { targetId: serviceId, approved, deciderPrincipalId: ADMIN.principalId, deciderScopes, actor, evidence });
        } catch (e: any) {
          code = String(e?.code);
        }
        const mode = String((await client.query('SELECT knowledge_subject_mode AS m FROM services WHERE id = $1', [serviceId])).rows[0].m);
        return { code, mode };
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    expect(await attempt(['services:admin', 'services:write', 'principals:admin'])).toEqual({ code: 'DECIDER_CEILING_EXCEEDED', mode: 'direct' });
    expect(await attempt([])).toEqual({ code: 'DECIDER_CEILING_EXCEEDED', mode: 'direct' });
    expect(await attempt(['root'])).toEqual({ code: null, mode: 'pairwise' });
    expect((await serviceRow(serviceId)).knowledge_subject_mode).toBe('direct');
  });

  it('D4: a stale before value lapses the item TARGET_CHANGED, committed; every filed field is compared, not only the first', async () => {
    const serviceId = await knowledgeService('d4');
    const filer = await connectorOf('d4', MEMBER.principalId);
    // Two fields; only the one sorted LAST moves after filing.
    const id = await fileOk(filer, { targetType: CONFIGURATION, targetId: serviceId, change: {
      before: { knowledgeClaimsMode: 'asserted', knowledgeSubjectMode: 'direct' },
      after: { knowledgeClaimsMode: 'asserted', knowledgeSubjectMode: 'pairwise' },
    } });
    // The direct owner-plane act, as root, meanwhile.
    const revision = String((await serviceRow(serviceId)).revision);
    const direct = await call({ ...ADMIN, headers: { ...ADMIN.headers, 'If-Match': `"${revision}"` } }, 'PATCH',
      `/services/${serviceId}/owner-plane`, { knowledgeSubjectMode: 'pairwise' });
    expect(direct.status).toBe(200);
    const moved = String((await serviceRow(serviceId)).knowledge_subject_mode);
    expect(moved).toBe('pairwise');
    const answer = await decide(ADMIN, id, 'approve');
    expect([answer.status, answer.json?.code, answer.json?.lapseReason]).toEqual([409, 'EDIT_STALE', 'TARGET_CHANGED']);
    const row = await approvalRow(id);
    expect([row.status, row.lapse_reason]).toEqual(['lapsed', 'TARGET_CHANGED']);
    expect(String((await serviceRow(serviceId)).knowledge_subject_mode)).toBe(moved);
    // A before that still holds applies: the same Service, a fresh request against its live value.
    const fresh = await fileOk(filer, { targetType: CONFIGURATION, targetId: serviceId, change: {
      before: { knowledgeRelevantGroups: [] }, after: { knowledgeRelevantGroups: [crypto.randomUUID().toUpperCase()] },
    } });
    const ok = await decide(ADMIN, fresh, 'approve');
    expect([ok.status, ok.json?.approval?.status]).toEqual([200, 'approved']);
  });

  it('D5: a bearer and the break-glass session are refused, the token unspent and the item pending', async () => {
    expect(STORED_SESSION_TARGETS).toContain(CONFIGURATION);
    const serviceId = await knowledgeService('d5');
    const id = await fileOk(await connectorOf('d5', MEMBER.principalId), { targetType: CONFIGURATION, targetId: serviceId, change: subjectAndRef('ka3-drill/d5') });
    const adminBearer = await connectorOf('d5-admin-bearer', ADMIN.principalId, ['principals:read', 'services:read']);
    const bearer = await call(adminBearer, 'POST', `/approvals/${id}/approve`, {});
    expect([401, 403]).toContain(bearer.status);
    const glass = await breakGlass();
    const refused = await decide(glass, id, 'approve');
    expect([refused.status, refused.json?.code]).toEqual([403, 'DECIDER_SESSION_KIND']);
    expect(await tokenConsumed(refused.tokenId)).toBe(false);
    expect((await approvalRow(id)).status).toBe('pending');
    expect((await serviceRow(serviceId)).knowledge_subject_mode).toBe('direct');
  });

  it('D6: approved or denied as filed: any edit is EDIT_ONLY_NARROWS and a fingerprint is UNKNOWN_FIELD, the token unspent', async () => {
    const serviceId = await knowledgeService('d6');
    const id = await fileOk(await connectorOf('d6', MEMBER.principalId), { targetType: CONFIGURATION, targetId: serviceId, change: subjectAndRef('ka3-drill/d6') });
    const edited = await decide(ADMIN, id, 'approve', { editedChange: { knowledgeSubjectMode: 'direct' } });
    expect([edited.status, edited.json?.code]).toEqual([422, 'EDIT_ONLY_NARROWS']);
    expect(await tokenConsumed(edited.tokenId)).toBe(false);
    const fingerprint = await decide(ADMIN, id, 'approve', { fingerprintConfirmation: { mode: 'typed', value: 'ab'.repeat(32) } },
      { token: edited.token, tokenId: edited.tokenId });
    expect([fingerprint.status, fingerprint.json?.code]).toEqual([422, 'UNKNOWN_FIELD']);
    expect(await tokenConsumed(edited.tokenId)).toBe(false);
    const denied = await decide(ADMIN, id, 'deny', { reason: 'not this one' }, { token: edited.token, tokenId: edited.tokenId });
    expect([denied.status, (await approvalRow(id)).status]).toEqual([200, 'denied']);
    expect((await serviceRow(serviceId)).knowledge_subject_mode).toBe('direct');
  });

  it("D7: the act's own refusal rolls the decision back: the item stays pending and the step-up unspent", async () => {
    const serviceId = await knowledgeService('d7');
    // Clearing the channel credential reference while the query endpoint stands: the owner-plane act refuses it
    // over the effective row (a knowledge source needs its credential reference in both claims modes).
    const id = await fileOk(await connectorOf('d7', MEMBER.principalId), { targetType: CONFIGURATION, targetId: serviceId, change: {
      before: { knowledgeCoreCredentialRef: REF_BEFORE }, after: { knowledgeCoreCredentialRef: null },
    } });
    const refused = await decide(ADMIN, id, 'approve');
    expect([refused.status, refused.json?.code]).toEqual([422, 'KNOWLEDGE_CREDENTIAL_REQUIRED']);
    expect(await tokenConsumed(refused.tokenId)).toBe(false);
    expect((await approvalRow(id)).status).toBe('pending');
    expect((await serviceRow(serviceId)).knowledge_core_credential_ref).toBe(REF_BEFORE);
  });
});

// ═════════════════════════════ (P) parity per plane ═════════════════════════════

describe('(P) parity per plane (E537): MCP, REST, the CLI and the session door', () => {
  it('P1: the same change files the same stored request on every plane, and each refuses a secret alike', async () => {
    const services = await Promise.all(['rest', 'mcp', 'cli', 'session'].map((label) => knowledgeService(`p1-${label}`)));
    const change = subjectAndRef('ka3-drill/p1');
    const restConn = await connectorOf('p1-rest', await makeAccount('user', 'p1-rest'));
    const mcpConn = await connectorOf('p1-mcp', await makeAccount('user', 'p1-mcp'));
    const cliConn = await connectorOf('p1-cli', await makeAccount('user', 'p1-cli'));
    const sessionPerson = await person('p1-session', 'user');

    const rest = await fileOk(restConn, { targetType: CONFIGURATION, targetId: services[0], change });
    const viaMcp = await mcp(mcpConn, 'relayhall_access_request', { action: 'file', kind: 'change', targetType: CONFIGURATION, targetId: services[1], change, reason: REASON });
    expect(viaMcp.isError ? viaMcp.text : 'ok').toBe('ok');
    const mcpId = String(JSON.parse(viaMcp.text).approval.id);
    const viaCli = await cli(cliConn.token!, ['access-request', 'file', '--kind', 'change', '--reason', REASON,
      '--target-type', CONFIGURATION, '--target-id', services[2], '--change-file', writeJson('p1-change', change)]);
    expect({ code: viaCli.code, stderr: viaCli.stderr }).toEqual({ code: 0, stderr: '' });
    const cliId = String(JSON.parse(viaCli.stdout).approval.id);
    const session = await fileSession(sessionPerson, { targetType: CONFIGURATION, targetId: services[3], change });
    if (!session.ok) throw new Error(`the session door refused: ${session.code}`);

    const specs = await Promise.all([rest, mcpId, cliId, session.id].map(async (id) => {
      const row = await approvalRow(id);
      const { serviceId, slug, name, ...facts } = row.change_spec.facts;
      return { targetType: row.target_type, before: row.change_spec.before, requested: row.change_spec.requested, facts, named: [serviceId, slug, name].every(Boolean) };
    }));
    for (const spec of specs.slice(1)) expect(spec).toEqual(specs[0]);
    expect(specs[0].requested).toEqual({ knowledgeCoreCredentialRef: 'ka3-drill/p1', knowledgeSubjectMode: 'pairwise' });

    const secret = { before: { deliverySecret: null }, after: { deliverySecret: 'drill' } };
    const target = await knowledgeService('p1-secret');
    const restRefused = await fileRest(restConn, { targetType: CONFIGURATION, targetId: target, change: secret });
    const mcpRefused = await mcp(mcpConn, 'relayhall_access_request', { action: 'file', kind: 'change', targetType: CONFIGURATION, targetId: target, change: secret, reason: REASON });
    const cliRefused = await cli(cliConn.token!, ['access-request', 'file', '--kind', 'change', '--reason', REASON,
      '--target-type', CONFIGURATION, '--target-id', target, '--change-file', writeJson('p1-secret', secret)]);
    const sessionRefused = await fileSession(sessionPerson, { targetType: CONFIGURATION, targetId: target, change: secret });
    expect(restRefused.ok ? 'filed' : restRefused.code).toBe('SECRET_VALUE_REFUSED');
    expect(sessionRefused.ok ? 'filed' : sessionRefused.code).toBe('SECRET_VALUE_REFUSED');
    expect(mcpRefused.isError).toBe(true);
    expect(mcpRefused.text).toContain('SECRET_VALUE_REFUSED');
    expect(cliRefused.code).not.toBe(0);
    expect(`${cliRefused.stdout}${cliRefused.stderr}`).toContain('SECRET_VALUE_REFUSED');
  });

  it('P2: the preview names the target as requestable on every filing door, decided by a root session only', async () => {
    const restConn = await connectorOf('p2', MEMBER.principalId);
    const restPreview = await call(restConn, 'GET', `/delegation/access-requests/preview?targetType=${CONFIGURATION}`);
    const sessionPreview = await call(MEMBER, 'GET', `/approvals/requests/preview?targetType=${CONFIGURATION}`);
    const mcpPreview = await mcp(restConn, 'relayhall_access_request', { action: 'preview', targetType: CONFIGURATION });
    const entries = [restPreview.json, sessionPreview.json, JSON.parse(mcpPreview.text)].map((body) => (body.requestable as any[])
      .map((entry) => ({ targetType: entry.targetType, grantees: entry.grantees, fields: entry.fields, deciders: entry.deciders.map((d: any) => d.standing) })));
    expect(entries[0]).toEqual([{ targetType: CONFIGURATION, grantees: 'none', fields: ['before', 'after'], deciders: ['root'] }]);
    expect(entries[1]).toEqual(entries[0]);
    expect(entries[2]).toEqual(entries[0]);
    // On a Service that is no knowledge source the preview answers the OUT rule, on every door.
    const plain = await plainService('p2');
    const query = `targetType=${CONFIGURATION}&targetId=${plain}`;
    const refused = [
      (await call(restConn, 'GET', `/delegation/access-requests/preview?${query}`)).json,
      (await call(MEMBER, 'GET', `/approvals/requests/preview?${query}`)).json,
      JSON.parse((await mcp(restConn, 'relayhall_access_request', { action: 'preview', targetType: CONFIGURATION, targetId: plain })).text),
    ].map((body) => ({ requestable: (body.requestable as any[]).length, refused: (body.refused as any[]).map((entry) => entry.code) }));
    for (const entry of refused) expect(entry).toEqual({ requestable: 0, refused: ['TARGET_NOT_REQUESTABLE'] });
  });
});
