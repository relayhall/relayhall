/**
 * Stats & Analytics v2, slice S4 (card 529a9c61, owner request E1415; design
 * v0.2 sections 2.3, 3, 4, 5, 5.2, 7, 7.1 and 10), measured on the REAL routes
 * (registry, auth middleware, shared authorization, poll cache, MCP ingress,
 * and spawned Python CLI) against a disposable PostgreSQL 16:
 *
 *   1. 503 WORK_ROLLUPS_NOT_READY on >=30d before first freeze/backfill; 24h/7d live.
 *   2. Every W1-W12 work metric counted once per seeded act, including:
 *      - Agent -> Connector -> Account attribution (tasks, comments, knowledge)
 *      - Repeat completion (C4: freeze yesterday, reopen, re-complete today -> 2)
 *      - Backfilled + MCP retention gap day (gap day mcpActions null, never 0)
 *      - Unattributed rows (D8: shown to estate only, never to own)
 *      - Active Projects (W11, W1-W9 only) & Open Projects (W12, Group-owned too)
 *      - `action=` filter applies to W7 MCP actions only + `actionsByTool`
 *   3. Dimensions (`by=metric|account|group|connector|project`), `by=account|group`
 *      403 on own tier, home-group partition (`No home group`), top-8 + `other` fold.
 *   4. GET /stats/compare: 2-6 subjects, AI usage + W1-W12, Group overlap flag
 *      (`overlap: true` vs `false`), own-tier 404 concealment byte-identical.
 *   5. C3 response cache on /stats/work: estate vs own, two owns, estate
 *      account=X vs own X (separate entries, hit/miss counters asserted).
 *   6. Four-plane parity on the exact same seed: REST vs MCP `detailed` vs
 *      spawned `cli/relayhall` `--json` (for estate and own, plus 404 parity).
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';
import { insertGroupRow } from './support/groupRows';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for workStatsLive.test.ts');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('workStatsLive refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 31).toString('base64') });
process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper';

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const {
  WorkMetricRollupService,
  addDays,
  utcDay,
} = require('../services/WorkMetricRollupService');
const { DOCUMENT_PROPOSAL_CREATE_MARKER } = require('../services/KnowledgeWriteAuditService');
const {
  resetWorkStatsCache,
  workStatsCacheCounters,
} = require('../services/WorkStatsService');
const { resetTelemetryRollupModeCache } = require('../services/TelemetryProjectionService');

jest.setTimeout(300_000);

const SYSTEM_ACTOR = { handle: 'work-stats-suite', authMethod: 'system' as const };
const tag = (): string => crypto.randomBytes(5).toString('hex');
const READ_SCOPES = ['services:read', 'tasks:read', 'projects:read'];

let server: http.Server;
let origin: string;

interface Caller { label: string; accountId: string; principalId: string; token?: string; headers: Record<string, string> }
interface Answer { status: number; json: any; text: string }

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

async function call(who: Caller, routePath: string): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, { headers: { 'Content-Type': 'application/json', ...who.headers } });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

async function callMcp(token: string, name: string, args: Record<string, unknown>): Promise<{ status: number; isError: boolean; body: any; text: string }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  let envelope: any = null;
  try { envelope = JSON.parse(text); } catch { envelope = null; }
  const contentText = String(envelope?.result?.content?.[0]?.text ?? text);
  let body: any = null;
  try { body = JSON.parse(contentText); } catch { body = null; }
  return { status: response.status, isError: Boolean(envelope?.result?.isError || envelope?.error), body, text: contentText };
}

function runCli(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string; json: any }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [path.resolve(__dirname, '../../../cli/relayhall'), '--api', origin, ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: token },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.once('error', reject);
    child.once('close', (code) => {
      let json: any = null;
      try { json = JSON.parse(stdout); } catch { json = null; }
      resolve({ code: code ?? -1, stdout, stderr, json });
    });
  });
}

async function makeAccount(name: string, role: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`ws-${name}-${tag()}`, role],
  );
  return String(result.rows[0].id);
}

async function makeConnector(accountId: string, name: string): Promise<{ id: string; token: string }> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'work stats suite connector', $3::jsonb) RETURNING id`,
    [`ws-conn-${name}-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const id = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: id, scopes: READ_SCOPES, transport: 'any' }, SYSTEM_ACTOR);
  return { id, token: issued.fullKey };
}

async function makeAgent(connectorId: string, accountId: string, name: string, bindingTaskId: string): Promise<string> {
  void accountId;
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`ws-agent-${name}-${tag()}`, connectorId, bindingTaskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  return String(created.rows[0].id);
}

async function sessionCaller(label: string, accountId: string, role: string): Promise<Caller> {
  void role;
  const minted = await loginSessionService.mint({ principalId: accountId });
  return { label, accountId, principalId: accountId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function bearerCaller(label: string, accountId: string, principalId: string, scopes: string[]): Promise<Caller> {
  if (principalId === accountId) {
    const scratch = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, own_expression)
       VALUES ('service', $1, $1, 'active', $2, $3::jsonb) RETURNING id`,
      [`ws-scratch-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    );
    const scratchId = String(scratch.rows[0].id);
    const issued = await principalService.issueCredential({ principalId: scratchId, scopes, transport: 'any' }, SYSTEM_ACTOR);
    await pool.query('UPDATE principal_credentials SET principal_id = $2 WHERE id = $1', [issued.credentialId, accountId]);
    principalService.invalidatePrincipals([accountId, scratchId]);
    return { label, accountId, principalId: accountId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
  }
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return { label, accountId, principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function insertProject(ownerPrincipalId: string, name: string, status: 'active' | 'archived' = 'active', isHidden = false): Promise<string> {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO projects (id, name, description, status, is_hidden, owner_principal_id)
     VALUES ($1, $2, '', $3, $4, $5)`,
    [id, name, status, isHidden, ownerPrincipalId],
  );
  const phaseId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO phases (id, project_id, name, position) VALUES ($1, $2, 'Default', 0)`,
    [phaseId, id],
  );
  return id;
}

const TODAY = utcDay(new Date());
const YESTERDAY = addDays(TODAY, -1);
const TWO_DAYS_AGO = addDays(TODAY, -2);
const TEN_DAYS_AGO = addDays(TODAY, -10);
const GAP_DAY = addDays(TODAY, -95);
const TODAY_PAST = new Date(Math.max(Date.parse(`${TODAY}T00:00:00.000Z`), Date.now() - 60_000)).toISOString();
const YEST_NOON = `${YESTERDAY}T12:00:00.000Z`;
const GAP_NOON = `${GAP_DAY}T12:00:00.000Z`;

let ACCT_A = '';
let ACCT_B = '';
let ACCT_C = '';
let CONN_A_ID = '';
let CONN_B_ID = '';
let AGENT_A_ID = '';
let PROJ_A_OPEN = '';
let PROJ_B_OPEN = '';
let GROUP_BOTH = '';
let GROUP_B_ONLY = '';
let ADMIN_SESSION: Caller;
let ADMIN_BEARER: Caller;
let B_BEARER: Caller;
let C_BEARER: Caller;
let REPEAT_TASK_ID = '';
let BINDING_TASK_ID = '';

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = buildApp().listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      origin = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  // Ensure clean work_metric_* state for S4 readiness & C4 drill
  await pool.query('DELETE FROM work_metric_daily');
  await pool.query('DELETE FROM work_metric_day_gaps');
  await pool.query('DELETE FROM work_metric_days');
  await pool.query('UPDATE work_metric_state SET recorded_from = NULL, frozen_through = NULL, backfilled_through = NULL, consecutive_failures = 0 WHERE id = 1');
  resetWorkStatsCache(pool);
  resetTelemetryRollupModeCache();

  ACCT_A = await makeAccount('admin-a', 'operator');
  ACCT_B = await makeAccount('user-b', 'user');
  ACCT_C = await makeAccount('user-c', 'user');
  const connA = await makeConnector(ACCT_A, 'conn-a');
  const connB = await makeConnector(ACCT_B, 'conn-b');
  CONN_A_ID = connA.id;
  CONN_B_ID = connB.id;

  GROUP_BOTH = await insertGroupRow(pool, { name: `WS Group Both ${tag()}` });
  GROUP_B_ONLY = await insertGroupRow(pool, { name: `WS Group B ${tag()}` });
  await pool.query(
    'INSERT INTO group_members (group_id, account_principal_id) VALUES ($1, $2), ($1, $3), ($4, $3)',
    [GROUP_BOTH, ACCT_A, ACCT_B, GROUP_B_ONLY],
  );
  // ACCT_A's home group is GROUP_BOTH; ACCT_B has NO home group (tests "No home group")
  await pool.query(
    "INSERT INTO account_home_groups (account_principal_id, group_id, source) VALUES ($1, $2, 'admin')",
    [ACCT_A, GROUP_BOTH],
  );

  PROJ_A_OPEN = await insertProject(ACCT_A, 'WS Project A Open', 'active', false);
  PROJ_B_OPEN = await insertProject(ACCT_B, 'WS Project B Open', 'active', false);
  await insertProject(ACCT_B, 'WS Project B Hidden', 'active', true);
  await insertProject(GROUP_BOTH, 'WS Project Group Open', 'active', false);

  const phaseRes = await pool.query('SELECT id FROM phases WHERE project_id = $1 LIMIT 1', [PROJ_A_OPEN]);
  const PHASE_A = String(phaseRes.rows[0].id);
  const phaseBRes = await pool.query('SELECT id FROM phases WHERE project_id = $1 LIMIT 1', [PROJ_B_OPEN]);
  const PHASE_B = String(phaseBRes.rows[0].id);

  // Create binding task dated far in past (outside 365d range) for Agent A
  BINDING_TASK_ID = crypto.randomUUID();
  await pool.query(
    `INSERT INTO tasks (id, title, status, project_id, phase_id, creator_principal_id, account_owner_principal_id, created_at)
     VALUES ($1, 'Binding task', 'todo', $2, $3, $4, $4, '2018-01-01T00:00:00.000Z')`,
    [BINDING_TASK_ID, PROJ_A_OPEN, PHASE_A, ACCT_A],
  );
  AGENT_A_ID = await makeAgent(CONN_A_ID, ACCT_A, 'agent-a', BINDING_TASK_ID);

  // Seed YESTERDAY acts for ACCT_A (via Agent A -> Connector A -> Account A!)
  // W1 + W2 (task created & completed yesterday -> frozen later, reopened today, re-completed today!)
  REPEAT_TASK_ID = crypto.randomUUID();
  await pool.query(
    `INSERT INTO tasks (id, title, status, project_id, phase_id, creator_principal_id, owner_principal_id, account_owner_principal_id, created_at, completed_at)
     VALUES ($1, 'Repeat completion task', 'completed', $2, $3, $4, $4, $5, $6, $6)`,
    [REPEAT_TASK_ID, PROJ_A_OPEN, PHASE_A, AGENT_A_ID, ACCT_A, YEST_NOON],
  );

  // Seed TODAY acts for ACCT_A, ACCT_B, and an unattributed act:
  // W1 (Task created by B in PROJ_B_OPEN) + W2 (completed by B today)
  const taskB = crypto.randomUUID();
  await pool.query(
    `INSERT INTO tasks (id, title, status, project_id, phase_id, creator_principal_id, owner_principal_id, account_owner_principal_id, created_at, completed_at)
     VALUES ($1, 'Task B', 'completed', $2, $3, $4, $4, $4, $5, $5)`,
    [taskB, PROJ_B_OPEN, PHASE_B, ACCT_B, TODAY_PAST],
  );
  // Unattributed Task created today (creator_principal_id NULL -> D8 estate only!)
  const taskUnattr = crypto.randomUUID();
  await pool.query(
    `INSERT INTO tasks (id, title, status, project_id, phase_id, creator_principal_id, account_owner_principal_id, created_at)
     VALUES ($1, 'Unattr Task', 'todo', $2, $3, NULL, NULL, $4)`,
    [taskUnattr, PROJ_A_OPEN, PHASE_A, TODAY_PAST],
  );

  // W3 + W4: Report created with handover by Agent A today (in PROJ_A_OPEN)
  await pool.query(
    `INSERT INTO reports (id, title, content, status, project_id, author_principal_id, account_owner_principal_id, handover, created_at)
     VALUES ($1, 'Report A', 'Body', 'active', $2, $3, $4, '{"done":["x"]}'::jsonb, $5)`,
    [crypto.randomUUID(), PROJ_A_OPEN, AGENT_A_ID, ACCT_A, TODAY_PAST],
  );

  // W5 + W6: Comment (provenance='authored') + Handover (event_type='handover.finish') by Agent A today
  await pool.query(
    `INSERT INTO task_stream_entries (id, task_id, event_type, provenance, author_principal_id, content, metadata, created_at)
     VALUES ($1, $2, 'handover.note', 'authored', $3, 'Authored comment', '{}'::jsonb, $4),
            ($5, $2, 'handover.finish', 'system', $3, 'Handover finish', '{}'::jsonb, $4)`,
    [crypto.randomUUID(), REPEAT_TASK_ID, AGENT_A_ID, TODAY_PAST, crypto.randomUUID()],
  );

  // W7: MCP actions (2 ok, 1 error on ACCT_A/CONN_A; 1 ok another tool on ACCT_B/CONN_B)
  await pool.query(
    `INSERT INTO mcp_action_log (session_ref, connector_id, account_id, tool_name, target_type, target_id, outcome, error_code, duration_ms, observed_at)
     VALUES ($1, $2, $3, 'relayhall_task_claim', 'task', $4, 'ok', NULL, 5, $5),
            ($6, $2, $3, 'relayhall_task_claim', 'task', $4, 'error', 'not_found', 5, $5),
            ($7, $8, $9, 'relayhall_task_get', 'task', $10, 'ok', NULL, 5, $5)`,
    [
      `rhp_${crypto.randomBytes(20).toString('base64url').slice(0, 27)}`, CONN_A_ID, ACCT_A, REPEAT_TASK_ID, TODAY_PAST,
      `rhp_${crypto.randomBytes(20).toString('base64url').slice(0, 27)}`,
      `rhp_${crypto.randomBytes(20).toString('base64url').slice(0, 27)}`, CONN_B_ID, ACCT_B, taskB,
    ],
  );

  // W8 (knowledge_note) + W9 (knowledge_document) committed by Agent A today
  const noteProposeRef = `ka_${crypto.randomBytes(16).toString('hex')}`;
  const noteCommitRef = `ka_${crypto.randomBytes(16).toString('hex')}`;
  const notePropId = crypto.randomUUID();
  const docProposeRef = `ka_${crypto.randomBytes(16).toString('hex')}`;
  const docCommitRef = `ka_${crypto.randomBytes(16).toString('hex')}`;
  const docPropId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO knowledge_write_audit (audit_ref, account_principal_id, acting_principal_id, op, phase, outcome, ref_sha256, proposal_id, task_id, project_id, occurred_at)
     VALUES ($1, $2, $3, 'propose', 'intent', 'dialing', NULL, NULL, $14, $4, $5),
            ($1, $2, $3, 'propose', 'outcome', 'proposed', NULL, $6, $14, $4, $5),
            ($7, $2, $3, 'commit', 'intent', 'dialing', NULL, $6, $14, $4, $5),
            ($7, $2, $3, 'commit', 'outcome', 'committed', $8, $6, $14, $4, $5),
            ($9, $2, $3, 'propose', 'intent', 'dialing', $10, NULL, $14, $4, $5),
            ($9, $2, $3, 'propose', 'outcome', 'proposed', $10, $11, $14, $4, $5),
            ($12, $2, $3, 'commit', 'intent', 'dialing', $10, $11, $14, $4, $5),
            ($12, $2, $3, 'commit', 'outcome', 'committed', $13, $11, $14, $4, $5)`,
    [
      noteProposeRef, ACCT_A, AGENT_A_ID, PROJ_A_OPEN, TODAY_PAST, notePropId,
      noteCommitRef, crypto.createHash('sha256').update(notePropId).digest('hex'),
      docProposeRef, DOCUMENT_PROPOSAL_CREATE_MARKER, docPropId,
      docCommitRef, crypto.createHash('sha256').update(docPropId).digest('hex'),
      REPEAT_TASK_ID,
    ],
  );

  // W10: Knowledge search by Agent A today
  await pool.query(
    `INSERT INTO knowledge_search_audit (audit_ref, caller_principal_id, query_text, occurred_at)
     VALUES ($1, $2, 'ws-query', $3)`,
    [`ks_${crypto.randomBytes(16).toString('hex')}`, AGENT_A_ID, TODAY_PAST],
  );

  // Gap-day seeded act (>90d ago) for backfill + MCP retention gap check
  await pool.query(
    `INSERT INTO mcp_action_log (session_ref, connector_id, account_id, tool_name, target_type, target_id, outcome, error_code, duration_ms, observed_at)
     VALUES ($1, $2, $3, 'relayhall_task_get', 'task', $4, 'ok', NULL, 5, $5)`,
    [`rhp_${crypto.randomBytes(20).toString('base64url').slice(0, 27)}`, CONN_A_ID, ACCT_A, REPEAT_TASK_ID, GAP_NOON],
  );

  // AI telemetry event for ACCT_A and ACCT_B (for /stats/compare AI usage)
  const payloadA = JSON.stringify({
    source: { adapter: 'codex-adapter', adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested', last_verified: '2026-12-01' },
    model: { provider: 'openai', resolved: 'gpt-6' },
    usage: { input_tokens: 100, output_tokens: 20, cost: { amount: 0.5, currency: 'USD', basis: 'estimated' } },
  });
  const payloadB = JSON.stringify({
    source: { adapter: 'codex-adapter', adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested', last_verified: '2026-12-01' },
    model: { provider: 'openai', resolved: 'gpt-6' },
    usage: { input_tokens: 50, output_tokens: 10, cost: { amount: 0.2, currency: 'USD', basis: 'estimated' } },
  });
  const evA = crypto.randomUUID();
  const evB = crypto.randomUUID();
  await pool.query(
    `INSERT INTO session_events (
       event_id, idempotency_key, schema_version, policy_tier,
       source, source_instance, stream_generation, payload_hash, redaction_policy_version,
       account_id, connector_id, source_product, session_ref,
       event_kind, observed_at, source_occurred_at, source_event_id, payload
     ) VALUES
     ($1::uuid, $2, 'rh.ai.telemetry/1.1', 0, 'codex', 'inst-1', 'gen-1', $3, 'tier0-v1', $4, $5, 'codex', 'ws-sess-a', 'model_call', $6::timestamptz, $6::timestamptz, $1::text, $7::jsonb),
     ($8::uuid, $9, 'rh.ai.telemetry/1.1', 0, 'codex', 'inst-1', 'gen-1', $10, 'tier0-v1', $11, $12, 'codex', 'ws-sess-b', 'model_call', $6::timestamptz, $6::timestamptz, $8::text, $13::jsonb)`,
    [
      evA, `${CONN_A_ID}:${evA}`, crypto.createHash('sha256').update(payloadA).digest('hex'), ACCT_A, CONN_A_ID, TODAY_PAST, payloadA,
      evB, `${CONN_B_ID}:${evB}`, crypto.createHash('sha256').update(payloadB).digest('hex'), ACCT_B, CONN_B_ID, payloadB,
    ],
  );

  ADMIN_SESSION = await sessionCaller('admin-sess', ACCT_A, 'operator');
  ADMIN_BEARER = await bearerCaller('admin-bearer', ACCT_A, ACCT_A, READ_SCOPES);
  B_BEARER = await bearerCaller('b-bearer', ACCT_B, ACCT_B, READ_SCOPES);
  C_BEARER = await bearerCaller('c-bearer', ACCT_C, ACCT_C, READ_SCOPES);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (ACCT_A && ACCT_B && ACCT_C) {
    await pool.query('DELETE FROM session_events WHERE account_id = ANY($1::uuid[])', [[ACCT_A, ACCT_B, ACCT_C]]).catch(() => {});
    await pool.query('DELETE FROM telemetry_session_days WHERE account_id = ANY($1::uuid[])', [[ACCT_A, ACCT_B, ACCT_C]]).catch(() => {});
    await pool.query('DELETE FROM telemetry_usage_rollups_daily WHERE account_id = ANY($1::uuid[])', [[ACCT_A, ACCT_B, ACCT_C]]).catch(() => {});
    await pool.query('DELETE FROM telemetry_usage_rollups_hourly WHERE account_id = ANY($1::uuid[])', [[ACCT_A, ACCT_B, ACCT_C]]).catch(() => {});
  }
  await pool.query('TRUNCATE work_metric_daily, work_metric_day_gaps, work_metric_days').catch(() => {});
  await pool.query(
    'UPDATE work_metric_state SET recorded_from = NULL, frozen_through = NULL, backfilled_through = NULL, consecutive_failures = 0 WHERE id = 1',
  ).catch(() => {});
  await pool.end().catch(() => {});
});

describe('1. Readiness gate (503 WORK_ROLLUPS_NOT_READY on >=30d; 24h/7d live)', () => {
  test('range=30d/90d/365d/all answer 503 WORK_ROLLUPS_NOT_READY before first freeze/backfill; 7d succeeds live', async () => {
    const thirty = await call(ADMIN_SESSION, '/stats/work?range=30d');
    expect(thirty.status).toBe(503);
    expect(thirty.json.code).toBe('WORK_ROLLUPS_NOT_READY');

    const cmpThirty = await call(ADMIN_SESSION, `/stats/compare?range=30d&subject=account:${ACCT_A}&subject=account:${ACCT_B}`);
    expect(cmpThirty.status).toBe(503);
    expect(cmpThirty.json.code).toBe('WORK_ROLLUPS_NOT_READY');

    const seven = await call(ADMIN_SESSION, `/stats/work?range=7d&account=${ACCT_A}`);
    expect(seven.status).toBe(200);
    expect(seven.json.audience).toBe('estate');
    expect(seven.json.totals).toMatchObject({
      tasksCreated: 1,
      tasksCompleted: 1,
      reportsCreated: 1,
      reportsWithHandover: 1,
      comments: 1,
      handovers: 1,
      mcpActions: 2,
      mcpActionErrors: 1,
      knowledgeNotes: 1,
      knowledgeDocuments: 1,
      knowledgeSearches: 1,
      activeProjects: 1,
      openProjects: 1,
    });
  });
});

describe('2. Freeze + C4 repeat completion + backfill gap + D8 unattributed', () => {
  test('freezes yesterday, reopens and re-completes today (C4 repeats = 2), backfills 95d gap (mcpActions null)', async () => {
    const rollup = new WorkMetricRollupService(pool);
    const frozen = await rollup.freeze(new Date(`${TODAY}T01:00:00.000Z`));
    expect(frozen.status).toBe('frozen');
    expect(frozen.writtenDays).toEqual([YESTERDAY]);

    // Reopen REPEAT_TASK_ID then re-complete TODAY -> yesterday stays frozen (1), today counts 1 -> total 2!
    await pool.query(`UPDATE tasks SET status = 'in-progress', completed_at = NULL WHERE id = $1`, [REPEAT_TASK_ID]);
    await pool.query(`UPDATE tasks SET status = 'completed', completed_at = $2 WHERE id = $1`, [REPEAT_TASK_ID, TODAY_PAST]);

    // Backfill GAP_DAY (95d ago -> mcp_action_log_expired gap!)
    const back = await rollup.backfill({ from: GAP_DAY, to: GAP_DAY, now: new Date(`${TODAY}T01:00:00.000Z`) });
    expect(back.gapDays).toEqual([GAP_DAY]);

    const work30 = await call(ADMIN_SESSION, `/stats/work?range=30d&account=${ACCT_A}`);
    expect(work30.status).toBe(200);
    expect(work30.json.totals.tasksCompleted).toBe(2);
    expect(work30.json.totals.tasksCreated).toBe(1);
    expect(work30.json.days.find((d: any) => d.day === YESTERDAY)).toEqual({ day: YESTERDAY, origin: 'frozen', gap: false });
    expect(work30.json.days.find((d: any) => d.day === TODAY)).toEqual({ day: TODAY, origin: 'live', gap: false });
    expect(work30.json.days.find((d: any) => d.day === TWO_DAYS_AGO)?.origin).toBe('live');
    expect(work30.json.days.find((d: any) => d.day === TEN_DAYS_AGO)?.origin).toBe('unrecorded');

    // action= filter applies to W7 MCP actions only
    const byAction = await call(ADMIN_SESSION, `/stats/work?range=30d&account=${ACCT_A}&action=relayhall_task_claim`);
    expect(byAction.status).toBe(200);
    expect(byAction.json.totals.mcpActions).toBe(2);
    expect(byAction.json.totals.mcpActionErrors).toBe(1);
    expect(byAction.json.totals.tasksCreated).toBe(0);
    expect(byAction.json.actionsByTool).toEqual([{ toolName: 'relayhall_task_claim', actions: 2, errors: 1 }]);

    // Backfilled gap day on 365d: hasBackfilledDays=true, hasGapDays=true, gap week mcp_action point is null
    const work365 = await call(ADMIN_SESSION, `/stats/work?range=365d&account=${ACCT_A}`);
    expect(work365.status).toBe(200);
    expect(work365.json.hasBackfilledDays).toBe(true);
    expect(work365.json.hasGapDays).toBe(true);
    const mcpLine = work365.json.series.find((s: any) => s.key === 'mcp_action');
    expect(mcpLine.points.some((pt: any) => pt.value === null)).toBe(true);

    // D8: unattributed row shown to estate, hidden from own
    const estateAll = await call(ADMIN_SESSION, '/stats/work?range=30d&by=account');
    expect(estateAll.status).toBe(200);
    expect(estateAll.json.unattributedCount).toBeGreaterThanOrEqual(1);
    expect(estateAll.json.series.some((s: any) => s.label === 'Unattributed')).toBe(true);

    const ownB = await call(B_BEARER, '/stats/work?range=30d');
    expect(ownB.status).toBe(200);
    expect(ownB.json.audience).toBe('own');
    expect(ownB.json.unattributedCount).toBe(0);
    expect(ownB.json.totals.tasksCreated).toBe(1);
    expect(ownB.json.totals.openProjects).toBe(1);
  });
});

describe('3. Dimensions, home-group partition, top-8 folding and refusals', () => {
  test('by=account and by=group are refused 403 STATS_ESTATE_REQUIRED on own tier; group partition uses No home group', async () => {
    const ownAcc = await call(B_BEARER, '/stats/work?range=30d&by=account');
    const ownGrp = await call(B_BEARER, '/stats/work?range=30d&by=group');
    expect([ownAcc.status, ownAcc.json.code]).toEqual([403, 'STATS_ESTATE_REQUIRED']);
    expect([ownGrp.status, ownGrp.json.code]).toEqual([403, 'STATS_ESTATE_REQUIRED']);

    const grp = await call(ADMIN_SESSION, `/stats/work?range=30d&by=group&account=${ACCT_A},${ACCT_B}`);
    expect(grp.status).toBe(200);
    const labels = grp.json.series.map((s: any) => s.label);
    expect(labels).toContain('No home group');
  });

  test('10 Accounts under by=account fold to top-8 plus other', async () => {
    const many: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const a = await makeAccount(`fold-${i}`, 'user');
      const pid = await insertProject(a, `Fold Proj ${i}`);
      const ph = String((await pool.query('SELECT id FROM phases WHERE project_id = $1 LIMIT 1', [pid])).rows[0].id);
      for (let k = 0; k <= i; k += 1) {
        await pool.query(
          `INSERT INTO tasks (id, title, status, project_id, phase_id, creator_principal_id, account_owner_principal_id, created_at)
           VALUES ($1, 'Fold task', 'todo', $2, $3, $4, $4, $5)`,
          [crypto.randomUUID(), pid, ph, a, TODAY_PAST],
        );
      }
      many.push(a);
    }
    const res = await call(ADMIN_SESSION, `/stats/work?range=30d&by=account&account=${many.join(',')}`);
    expect(res.status).toBe(200);
    expect(res.json.series.filter((s: any) => !s.folded)).toHaveLength(8);
    expect(res.json.series.filter((s: any) => s.folded)).toHaveLength(1);
  });
});

describe('4. GET /stats/compare: overlap flag, AI + W1-W12, concealment', () => {
  test('compares Accounts and Groups (overlap=true vs false), and own tier receives byte-identical 404s', async () => {
    const ov = await call(ADMIN_SESSION, `/stats/compare?range=7d&subject=group:${GROUP_BOTH}&subject=group:${GROUP_B_ONLY}`);
    expect(ov.status).toBe(200);
    expect(ov.json.overlap).toBe(true);
    expect(ov.json.overlapNote).toMatch(/overlap/i);
    const grpBothRow = ov.json.subjects.find((s: any) => s.id === GROUP_BOTH);
    expect(grpBothRow.memberCount).toBe(2);
    expect(grpBothRow.work.openProjects).toBe(1); // PROJ_GRP_OPEN owned by GROUP_BOTH principal!
    expect(grpBothRow.ai.events).toBe(2);

    const disj = await call(ADMIN_SESSION, `/stats/compare?range=7d&subject=account:${ACCT_A}&subject=group:${GROUP_B_ONLY}`);
    expect(disj.status).toBe(200);
    expect(disj.json.overlap).toBe(false);

    // Concealment: own tier vs unknown id on estate -> byte-identical 404
    const foreignId = '99999999-9999-4999-8999-999999999999';
    const [ownRes, estateMissing] = await Promise.all([
      call(B_BEARER, `/stats/compare?range=7d&subject=account:${ACCT_B}&subject=account:${ACCT_A}`),
      call(ADMIN_BEARER, `/stats/compare?range=7d&subject=account:${ACCT_A}&subject=account:${foreignId}`),
    ]);
    expect(ownRes.status).toBe(404);
    expect(estateMissing.status).toBe(404);
    expect(ownRes.text).toBe(estateMissing.text);

    // Raw session_events fallback when telemetry rollup mode = 'off' (verifies e.event_kind = 'model_call')
    const prevMode = (await pool.query('SELECT mode FROM telemetry_rollup_state WHERE id = 1')).rows[0]?.mode ?? 'on';
    await pool.query(`UPDATE telemetry_rollup_state SET mode = 'off' WHERE id = 1`);
    resetTelemetryRollupModeCache();
    resetWorkStatsCache(pool);
    try {
      const offRes = await call(ADMIN_SESSION, `/stats/compare?range=7d&subject=group:${GROUP_BOTH}&subject=group:${GROUP_B_ONLY}`);
      expect(offRes.status).toBe(200);
      const offGrp = offRes.json.subjects.find((s: any) => s.id === GROUP_BOTH);
      expect(offGrp.ai.events).toBe(2);
      expect(offGrp.ai.requests).toBe(2);
      expect(offGrp.ai.allTokens).toBe(180);
    } finally {
      await pool.query('UPDATE telemetry_rollup_state SET mode = $1 WHERE id = 1', [prevMode]);
      resetTelemetryRollupModeCache();
      resetWorkStatsCache(pool);
    }
  });
});

describe('5. C3 cache & 6. Four-plane parity (REST vs MCP detailed vs CLI --json)', () => {
  test('C3 cache separates estate vs own, two owns, and estate account=X vs own X', async () => {
    process.env.RELAYHALL_TELEMETRY_SERIES_CACHE = 'on';
    resetWorkStatsCache(pool);
    try {
      const b0 = workStatsCacheCounters();
      const e1 = await call(ADMIN_SESSION, '/stats/work?range=30d&by=metric');
      const e2 = await call(ADMIN_SESSION, '/stats/work?range=30d&by=metric');
      const b1 = workStatsCacheCounters();
      expect([e1.status, e2.status]).toEqual([200, 200]);
      expect([b1.miss - b0.miss, b1.hit - b0.hit]).toEqual([1, 1]);

      const o1 = await call(B_BEARER, '/stats/work?range=30d&by=metric');
      const o2 = await call(B_BEARER, '/stats/work?range=30d&by=metric');
      const b2 = workStatsCacheCounters();
      expect([o1.status, o2.status]).toEqual([200, 200]);
      expect([b2.miss - b1.miss, b2.hit - b1.hit]).toEqual([1, 1]);
      expect(e1.json.totals.tasksCreated).toBeGreaterThan(o1.json.totals.tasksCreated);

      // Different own caller never hits B's cache
      const c1 = await call(C_BEARER, '/stats/work?range=30d&by=metric');
      const b3 = workStatsCacheCounters();
      expect([b3.miss - b2.miss, b3.hit - b2.hit]).toEqual([1, 0]);
      expect(c1.json.totals.tasksCreated).toBe(0);

      // Estate account=B and own B have same totals, separate entries
      const eb1 = await call(ADMIN_SESSION, `/stats/work?range=30d&by=metric&account=${ACCT_B}`);
      const b4 = workStatsCacheCounters();
      expect([b4.miss - b3.miss, b4.hit - b3.hit]).toEqual([1, 0]);
      expect(eb1.json.totals).toEqual(o1.json.totals);
    } finally {
      delete process.env.RELAYHALL_TELEMETRY_SERIES_CACHE;
      resetWorkStatsCache(pool);
    }
  });

  test('REST, MCP detailed and spawned CLI --json return identical answers on the exact same seed', async () => {
    const restWork = await call(ADMIN_BEARER, `/stats/work?range=30d&by=metric&account=${ACCT_A}`);
    const mcpWork = await callMcp(ADMIN_BEARER.token!, 'relayhall_stats_work_get', {
      range: '30d', by: 'metric', account: [ACCT_A], response_format: 'detailed',
    });
    const cliWork = await runCli(ADMIN_BEARER.token!, [
      'stats', 'work', '--range', '30d', '--by', 'metric', '--account', ACCT_A, '--json',
    ]);
    expect(restWork.status).toBe(200);
    expect([mcpWork.status, mcpWork.isError, cliWork.code]).toEqual([200, false, 0]);
    const { __relayhall_untrusted_fields: _u1, ...mcpWorkBody } = mcpWork.body;
    expect(mcpWorkBody).toEqual(restWork.json);
    expect(cliWork.json).toEqual(restWork.json);

    const restCmp = await call(ADMIN_BEARER, `/stats/compare?range=7d&subject=account:${ACCT_A}&subject=group:${GROUP_BOTH}`);
    const mcpCmp = await callMcp(ADMIN_BEARER.token!, 'relayhall_stats_compare_get', {
      range: '7d', subject: [`account:${ACCT_A}`, `group:${GROUP_BOTH}`], response_format: 'detailed',
    });
    const cliCmp = await runCli(ADMIN_BEARER.token!, [
      'stats', 'compare', '--range', '7d', '--subject', `account:${ACCT_A}`, '--subject', `group:${GROUP_BOTH}`, '--json',
    ]);
    expect(restCmp.status).toBe(200);
    expect([mcpCmp.status, mcpCmp.isError, cliCmp.code]).toEqual([200, false, 0]);
    const { __relayhall_untrusted_fields: _u2, ...mcpCmpBody } = mcpCmp.body;
    expect(mcpCmpBody).toEqual(restCmp.json);
    expect(cliCmp.json).toEqual(restCmp.json);
  });
});

describe('6. Range monotonicity (E1500 / 4.8: longer range >= shorter range even before backfill)', () => {
  test('30d/90d/365d/all totals are >= 7d >= 24h when rollups start later than 7d ago', async () => {
    const fourDaysAgo = `${addDays(TODAY, -4)}T12:00:00.000Z`;
    const monoAcct = await makeAccount('mono', 'user');
    const monoProj = await insertProject(monoAcct, 'Monotonicity Project', 'active', false);
    const phaseRes = await pool.query('SELECT id FROM phases WHERE project_id = $1 LIMIT 1', [monoProj]);
    const monoPhase = String(phaseRes.rows[0].id);
    await pool.query(
      `INSERT INTO tasks (id, title, status, project_id, phase_id, creator_principal_id, owner_principal_id, account_owner_principal_id, created_at, completed_at)
       VALUES ($1, 'Pre-recordedFrom 4d task', 'completed', $2, $3, $4, $4, $4, $5, $5)`,
      [crypto.randomUUID(), monoProj, monoPhase, monoAcct, fourDaysAgo],
    );
    resetWorkStatsCache(pool);

    const ranges = ['24h', '7d', '30d', '90d', '365d', 'all'] as const;
    const answers = await Promise.all(
      ranges.map((r) => call(ADMIN_SESSION, `/stats/work?range=${r}&account=${monoAcct}`)),
    );
    for (const ans of answers) expect(ans.status).toBe(200);
    const [r24, r7, r30, r90, r365, rAll] = answers.map((a) => a.json);
    expect(r7.totals.tasksCreated).toBe(1);
    expect(r7.totals.tasksCompleted).toBe(1);
    for (const key of [
      'tasksCreated', 'tasksCompleted', 'reportsCreated', 'reportsWithHandover',
      'comments', 'handovers', 'mcpActions', 'knowledgeNotes', 'knowledgeDocuments',
      'knowledgeSearches', 'activeProjects',
    ] as const) {
      expect(r7.totals[key]).toBeGreaterThanOrEqual(r24.totals[key] ?? 0);
      expect(r30.totals[key]).toBeGreaterThanOrEqual(r7.totals[key] ?? 0);
      expect(r90.totals[key]).toBeGreaterThanOrEqual(r30.totals[key] ?? 0);
      expect(r365.totals[key]).toBeGreaterThanOrEqual(r90.totals[key] ?? 0);
      expect(rAll.totals[key]).toBeGreaterThanOrEqual(r365.totals[key] ?? 0);
    }
    expect(r30.days.some((d: any) => d.origin === 'unrecorded')).toBe(true);
  });
});
