/**
 * Card f3322b25 (owner ruling E767, ratified design E830): the Task Report link
 * door on a real disposable PostgreSQL, through the production routers, the
 * MCP ingress and the CLI.
 *
 * "Linked" is at least one LIVE task_references row (unlinked_at IS NULL) of
 * kind `report`. I1: a live row implies the Task is in the Report's task_ids.
 * I2: a Task in task_ids implies a live row, except a native verdict Report.
 *
 * What it proves, each against stored rows read back:
 *   - the matrix: every actor (Assignee, claimant Agent under a Warrant,
 *     Shepherd, Verifier, verifier-agent, account owner, the account's Main,
 *     a Main that is also the claimant, administrator, grant holder, stranger)
 *     in every state (todo, in-progress, review, rejected -> in-progress,
 *     completed, archived) for link, unlink and relink, plus every
 *     evidence-of-record condition (a)-(e) on unlink; the GET /tasks/{id}
 *     `reportLinkAccess` hint equals what the door then does;
 *   - the E762 scenarios: an implementer never removes its own failing Report
 *     (door, W1, W3, soft and hard delete, W4 injection) and the Verifier
 *     still reads it on every review input;
 *   - the readers of classes E and D drop an unlinked Report and keep a
 *     relinked one; class R (role-holder read) keeps read after unlink;
 *   - concealment: identical bytes for absent and unreadable Reports and
 *     Tasks; stream, timeline and the unlinked count omit what the viewer
 *     cannot read; GET /tasks/{id}/references carries no unlink field;
 *   - I1/I2 over every Task this run created after every writer W1-W8;
 *   - REST, MCP and CLI parity; the two review-time locks and their codes;
 *   - B1 (re-check 302e401b): a Report delete locks the linked Task rows
 *     first, then the Report, so a review entry, a completion, a review attempt
 *     or a new link that lands during the delete is serialised with it, never
 *     decided around; and link, unlink and delete never deadlock;
 *   - B2 (re-check c925f587): the Report-side link door (POST and PATCH
 *     /reports task_ids) locks its Tasks in ascending id order through the
 *     same helper as the delete, answers lock contention with the retryable
 *     TASK_REVIEW_EVIDENCE_BUSY, and refuses a caller without standing before
 *     any lock, with the old bytes.
 *
 * Every test name starts `E767 ` so a mutation drill can name its red set.
 * It FAILS (never skips) without RELAYHALL_TEST_DB_URL
 * (`npm run test:task-report-links`). Rows are written under random handles
 * and titles carrying this run's marker, so it can share a database.
 */
import http from 'http';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for the Task Report link suite; it never skips');
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/i.test(database);
const ci = process.env.CI === 'true' && parsed.hostname === 'postgres' && database === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'clawboard', 'clawboard_dev', 'clawboard_prod'].includes(database)
  || (!local && !ci)) {
  throw new Error('The Task Report link suite requires an explicitly disposable local test database or the CI service database');
}
Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password), NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_TELEMETRY_PEPPERS: JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: 'test',
});
delete process.env.BOOT_CHECK;

const express = require('express');
const { pool } = require('../db/connection');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { reportManager } = require('../services/ReportManager');
const { taskElementService } = require('../services/TaskElementService');
const { taskManagerDB } = require('../services/TaskManagerDB');
const { accessVehicleService } = require('../services/AccessVehicleService');
const { nativeReviewService } = require('../services/NativeReviewService');
const { TaskReviewerService } = require('../services/TaskReviewerService');
const { stuckActivityAtSql } = require('../services/TelemetryService');
const { reviewBusyCode } = require('../services/TaskReportLinkService');
const { NATIVE_REVIEW_INPUT_REPORTS_SQL, reviewDigest } = require('../utils/nativeReview');
const { TASK_REFERENCE_PUBLIC_COLUMNS } = require('../utils/taskReferenceColumns');
const { connectorHoldService } = require('../services/ConnectorHoldService');
const { verifierTaskActAllowed } = require('../services/ExplicitTaskActionCaps');
const { pointAuthorizationTarget } = require('../middleware/sharedAuthorization');
const { requiredScopeFor } = require('../utils/scopeMap');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(120000);

const RUN = crypto.randomBytes(4).toString('hex');
const tag = () => `trl-${RUN}-${crypto.randomBytes(5).toString('hex')}`;
const hex64 = () => crypto.randomBytes(32).toString('hex');
const REVIEW_LOCK_KEY = 1397653301;
const CLI = path.resolve(__dirname, '..', '..', '..', 'cli', 'relayhall');
const SCOPES = ['tasks:read', 'tasks:write', 'reports:read', 'reports:write', 'projects:read'];

interface Caller { id: string; headers: Record<string, string>; token?: string; serviceId?: string }
let server: http.Server; let origin: string;

// ── principals ──────────────────────────────────────────────────────────────

async function human(role = 'user'): Promise<Caller> {
  const id = (await pool.query("INSERT INTO principals(kind,handle,display_name,status,role) VALUES('human',$1,$1,'active',$2) RETURNING id",
    [tag(), role])).rows[0].id;
  const session = await loginSessionService.mint({ principalId: id });
  return { id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` } };
}
async function bearer(principalId: string, issuer: string, scopes = SCOPES): Promise<string> {
  const key = await principalService.issueCredential({ principalId, scopes, transport: 'any' },
    { principalId: issuer, handle: 'task-report-link-fixture', authMethod: 'system' });
  return key.fullKey;
}
/** A Connector under `parent` with a published service; `main` makes it the parent Account's appointed Main. */
async function connector(parent: Caller, opts: { main?: boolean; scopes?: string[]; nativeReview?: boolean } = {}): Promise<Caller> {
  const id = (await pool.query(
    `INSERT INTO principals(kind,handle,display_name,status,role,parent_principal_id,purpose,own_expression,owner_control_account_id)
     VALUES('service',$1,$1,'active','user',$2,'Task Report link fixture connector',$3::jsonb,$4) RETURNING id`,
    [tag(), parent.id, JSON.stringify({ scopes: 'parent', objects: 'parent' }), opts.main ? parent.id : null])).rows[0].id;
  const descriptor = opts.nativeReview
    ? { options: [], telemetry: { tier: 'presence', products: ['claude-code'] }, nativeReview: { protocolVersion: 1, sourceProduct: 'claude-code' } }
    : { options: [], telemetry: { tier: 'full', products: ['task-report-link-fixture'] } };
  const serviceId = (await pool.query(
    `INSERT INTO services(slug,name,kind,status,principal_id,delivery_mode,delivery_poll_interval_seconds,current_descriptor_version${opts.nativeReview ? ',telemetry_tier' : ''})
     VALUES($1,$1,'connector','published',$2,'poll',30,1${opts.nativeReview ? ",'presence'" : ''}) RETURNING id`, [tag(), id])).rows[0].id;
  await pool.query('INSERT INTO service_descriptor_versions(service_id,version,descriptor,content_hash) VALUES($1,1,$2::jsonb,$3)',
    [serviceId, JSON.stringify(descriptor), opts.nativeReview ? reviewDigest(descriptor) : crypto.createHash('sha256').update(JSON.stringify(descriptor)).digest('hex')]);
  const token = await bearer(id, parent.id, opts.scopes ?? SCOPES);
  return { id, serviceId, token, headers: { Authorization: `Bearer ${token}` } };
}
async function warrant(holder: string): Promise<string> {
  const profile = (await pool.query('INSERT INTO access_profiles(name) VALUES($1) RETURNING id', [tag()])).rows[0].id;
  const version = (await pool.query('INSERT INTO access_profile_versions(profile_id,version_number) VALUES($1,1) RETURNING id', [profile])).rows[0].id;
  return (await pool.query('INSERT INTO warrants(name,holder_principal_id,ceiling_profile_version_id,created_by_principal_id) VALUES($1,$2,$3,$2) RETURNING id',
    [tag(), holder, version])).rows[0].id;
}
/** A task-bound Agent of `parent`, minted under `parent`'s live Warrant. */
async function agent(parent: Caller, taskId: string, role: 'implementer' | 'verifier'): Promise<Caller> {
  const warrantId = await warrant(parent.id);
  const id = (await pool.query(
    `INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,bound_task_id,bound_task_role,minted_under_warrant_id,purpose,own_expression)
     VALUES('agent',$1,$1,'active',$2,$3,$4,$5,'Task Report link fixture agent',$6::jsonb) RETURNING id`,
    [tag(), parent.id, taskId, role, warrantId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id;
  const token = await bearer(id, parent.id);
  return { id, token, headers: { Authorization: `Bearer ${token}` } };
}

// The standing cast. Every fixture Task is owned by `owner` (its account
// owner), shepherded by `shepherd`, verified by the service `verifierConnector`
// and claimed by `assignee` unless a cell says otherwise.
let owner: Caller; let assignee: Caller; let shepherd: Caller; let admin: Caller; let grantHolder: Caller;
let stranger: Caller; let linker: Caller; let verifierParent: Caller; let verifierConnector: Caller;
let implementingParent: Caller; let implementingConnector: Caller; let main: Caller;

// ── Tasks, Reports, links ───────────────────────────────────────────────────

type State = 'todo' | 'in-progress' | 'review' | 'rejected-in-progress' | 'completed' | 'archived';
const STATES: State[] = ['todo', 'in-progress', 'review', 'rejected-in-progress', 'completed', 'archived'];
const runTasks: string[] = [];

async function makeTask(state: State, claimant: string | null = assignee.id, fields: { executionServiceId?: string; minutesAgo?: number; creator?: string } = {}): Promise<string> {
  const status = state === 'rejected-in-progress' ? 'in-progress' : state;
  const ago = fields.minutesAgo ?? 180;
  const creatorId = fields.creator ?? owner.id;
  const id = (await pool.query(
    `INSERT INTO tasks(title,description,status,auto_start,visibility,creator_principal_id,owner_principal_id,account_owner_principal_id,
                       shepherd_principal_id,verifier_principal_id,success_criteria,created_at,started_at,completed_at,archived_at)
     VALUES($1,'Review the linked evidence',$2,false,'private',$3,$4,$3,$5,$6,$7,NOW() - make_interval(mins => $8),
            CASE WHEN $9::boolean THEN NOW() - make_interval(mins => $8) END,
            CASE WHEN $10::boolean THEN NOW() END, CASE WHEN $11::boolean THEN NOW() END) RETURNING id`,
    [`Task report link ${tag()}`, status, creatorId, claimant, shepherd.id, verifierConnector.id,
      JSON.stringify(['The evidence is reviewed']), ago, ['in-progress', 'review', 'completed'].includes(status),
      status === 'completed', status === 'archived'])).rows[0].id;
  if (fields.executionServiceId) {
    await pool.query('UPDATE tasks SET execution_service_id=$2, execution_descriptor_version=1, execution_profile=$3::jsonb WHERE id=$1',
      [id, fields.executionServiceId, JSON.stringify({ serviceId: fields.executionServiceId, descriptorVersion: 1, options: {} })]);
  }
  // A rejected review sent the Task back to work; the attempt predates every
  // fixture link (60 minutes ago), so on its own it is NOT evidence of record.
  if (state === 'rejected-in-progress') await attempt(id, 60, 'rejected');
  runTasks.push(id);
  return id;
}
/** A Task of ANOTHER Account (implementingParent's), where the standing cast holds nothing. */
async function foreignTask(): Promise<string> {
  const id = await makeTask('in-progress', implementingParent.id, { creator: implementingParent.id });
  await pool.query('UPDATE tasks SET account_owner_principal_id=$2, shepherd_principal_id=$2 WHERE id=$1', [id, implementingParent.id]);
  return id;
}
async function report(opts: { minutesAgo?: number; author?: string; visibility?: string; handover?: boolean;
  progressOf?: string; status?: 'active' | 'archived'; title?: string } = {}): Promise<string> {
  return (await pool.query(
    `INSERT INTO reports(title,content,author,author_principal_id,visibility,task_ids,created_at,updated_at,handover,origin,source_task_id,status)
     VALUES($1,'npm test: 3 failed','task-report-link-fixture',$2,$3,'{}'::uuid[],NOW() - make_interval(mins => $4),NOW() - make_interval(mins => $4),
            $5::jsonb,$6,$7,$8) RETURNING id`,
    [opts.title ?? `Evidence ${tag()}`, opts.author ?? linker.id, opts.visibility ?? 'shared', opts.minutesAgo ?? 30,
      opts.handover ? JSON.stringify({ version: 1, summary: 'handover' }) : null,
      opts.progressOf ? 'task-report' : 'api', opts.progressOf ?? null, opts.status ?? 'active'])).rows[0].id;
}
/** A live link written straight into both carriers (I1 and I2 hold), attributed to `by`. */
async function seedLink(taskId: string, reportId: string, opts: { by?: string | null; minutesAgo?: number; metadata?: Record<string, unknown> } = {}): Promise<string> {
  const row = (await pool.query(
    `INSERT INTO task_references(task_id,kind,target_id,target_uri,label,metadata,created_by_principal_id,created_at)
     VALUES($1,'report',$2,$6,'fixture',$3::jsonb,$4,NOW() - make_interval(mins => $5)) RETURNING id`,
    [taskId, reportId, JSON.stringify(opts.metadata ?? { source: 'fixture' }), opts.by === undefined ? linker.id : opts.by, opts.minutesAgo ?? 20,
      `/reports/${reportId}`])).rows[0].id;
  await pool.query(`UPDATE reports SET task_ids = array_append(task_ids, $1::uuid) WHERE id = $2 AND NOT ($1::uuid = ANY(task_ids))`, [taskId, reportId]);
  return row;
}
/** An unlinked row (soft history) and the Report out of task_ids. */
async function seedUnlinked(taskId: string, reportId: string, minutesAgo = 40): Promise<string> {
  return (await pool.query(
    `INSERT INTO task_references(task_id,kind,target_id,target_uri,label,metadata,created_by_principal_id,created_at,
                                 unlinked_at,unlinked_by_principal_id,unlink_basis,unlink_reason)
     VALUES($1,'report',$2,$6,'fixture','{"source":"fixture"}'::jsonb,$3,NOW() - make_interval(mins => $4),
            NOW() - make_interval(mins => $4 - 5),$5,'shepherd','fixture unlink') RETURNING id`,
    [taskId, reportId, linker.id, minutesAgo, shepherd.id, `/reports/${reportId}`])).rows[0].id;
}
async function attempt(taskId: string, minutesAgo: number, status = 'rejected', q: { query: (...args: any[]) => Promise<any> } = pool): Promise<void> {
  const id = crypto.randomUUID();
  const n = Number((await pool.query('SELECT COALESCE(MAX(attempt_no),0)+1 AS n FROM task_review_attempts WHERE task_id=$1', [taskId])).rows[0].n);
  const snapshot = new Date().toISOString();
  await q.query(
    `INSERT INTO task_review_attempts(id,task_id,attempt_no,status,task_snapshot_updated_at,review_slice_version,review_slice_hash,review_slice,
                                      implementation_receipt_hash,idempotency_key,created_at,finished_at)
     VALUES($1,$2,$3,$4,$5,0,$6,$7::jsonb,$8,$9,NOW() - make_interval(mins => $10),
            CASE WHEN $11::boolean THEN NULL ELSE NOW() END)`,
    [id, taskId, n, status, snapshot, hex64(),
      JSON.stringify([{ kind: 'legacy_review_attempt', attempt_id: id, task_id: taskId, attempt_no: n, task_snapshot_updated_at: snapshot }]),
      hex64(), `trl-${id}`, minutesAgo, ['pending', 'running'].includes(status)]);
}
/** A native review request row on the Task, `minutesAgo` minutes old. */
async function nativeRequest(taskId: string, minutesAgo: number, state = 'rejected'): Promise<void> {
  await pool.query(
    `INSERT INTO task_native_reviews(task_id,service_id,descriptor_version,verifier_principal_id,requested_by_principal_id,request_key,state,
                                     input_digest,review_scope,criteria,report_ids,created_at,finished_at)
     VALUES($1,$2,1,$3,$4,$5,$6,$7,'{"kind":"task_final"}'::jsonb,'[]'::jsonb,'{}'::uuid[],NOW() - make_interval(mins => $8),NOW())`,
    [taskId, verifierConnector.serviceId, verifierConnector.id, owner.id, crypto.randomUUID(), state, hex64(), minutesAgo]);
}
async function grant(principalId: string, taskId: string, verb: string): Promise<void> {
  await pool.query("INSERT INTO grants(grantee_type,grantee_id,resource_type,resource_id,verb,granted_by_principal_id) VALUES('principal',$1,'task',$2,$3,$4)",
    [principalId, taskId, verb, owner.id]);
}

// ── reading the stored state back ──────────────────────────────────────────

const rowsOf = async (taskId: string, reportId: string) => (await pool.query(
  `SELECT * FROM task_references WHERE task_id=$1 AND kind='report' AND target_id=$2 ORDER BY created_at, id`, [taskId, reportId])).rows;
const liveRows = async (taskId: string, reportId: string) => (await rowsOf(taskId, reportId)).filter((row: any) => row.unlinked_at === null);
const taskIdsOf = async (reportId: string): Promise<string[]> =>
  ((await pool.query('SELECT task_ids FROM reports WHERE id=$1', [reportId])).rows[0]?.task_ids ?? []).map(String);
const streamOf = async (taskId: string, reportId: string) => (await pool.query(
  `SELECT event_type, provenance, metadata, author_principal_id FROM task_stream_entries
    WHERE task_id=$1 AND event_type IN ('task.report_linked','task.report_unlinked') AND metadata->>'reportId'=$2 ORDER BY stream_offset`,
  [taskId, reportId])).rows;
const feedOf = async (taskId: string) => (await pool.query(
  `SELECT name, payload FROM feed_events WHERE object_type='task' AND object_id=$1 AND name IN ('task.report_linked','task.report_unlinked') ORDER BY cursor`,
  [taskId])).rows;
const auditOf = async (taskId: string, action: string) => (await pool.query(
  'SELECT actor_principal_id, metadata FROM audit_events WHERE resource_type=$1 AND resource_id=$2 AND action=$3 ORDER BY occurred_at, id',
  ['task', taskId, action])).rows;

/** I1 and I2 in ONE query over every Task this run created: the count of violations of each. */
async function invariantViolations(): Promise<{ i1: any[]; i2: any[] }> {
  const result = (await pool.query(
    `WITH run_tasks AS (SELECT unnest($1::uuid[]) AS id)
     SELECT 'I1' AS rule, tr.task_id::text AS task_id, tr.target_id::text AS report_id
       FROM task_references tr JOIN run_tasks rt ON rt.id = tr.task_id JOIN reports r ON r.id = tr.target_id
      WHERE tr.kind = 'report' AND tr.unlinked_at IS NULL AND r.deleted_at IS NULL
        AND NOT (tr.task_id = ANY(COALESCE(r.task_ids, '{}'::uuid[])))
     UNION ALL
     SELECT 'I2', linked.task_id::text, r.id::text
       FROM reports r CROSS JOIN LATERAL unnest(r.task_ids) AS linked(task_id) JOIN run_tasks rt ON rt.id = linked.task_id
      WHERE r.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM task_references tr WHERE tr.task_id = linked.task_id AND tr.kind = 'report'
                         AND tr.target_id = r.id AND tr.unlinked_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM task_native_reviews v WHERE v.task_id = linked.task_id AND v.verdict->>'reportId' = r.id::text)`,
    [runTasks])).rows;
  return { i1: result.filter((row: any) => row.rule === 'I1'), i2: result.filter((row: any) => row.rule === 'I2') };
}
async function expectInvariants(): Promise<void> {
  expect(await invariantViolations()).toEqual({ i1: [], i2: [] });
}

// ── the three planes ────────────────────────────────────────────────────────

async function rest(who: Caller, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}) {
  const response = await fetch(origin + routePath, { method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text(); let json: any; try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status, json, text, replayed: response.headers.get('retry-replayed') };
}
const answered = (answer: { status: number; json: any }) => ({ status: answer.status, code: answer.json?.code });
const idem = () => ({ 'Idempotency-Key': crypto.randomUUID() });
const link = (who: Caller, taskId: string, reportId: string, acknowledgeShepherd = false) =>
  rest(who, 'POST', `/tasks/${taskId}/report-links`, { reportId, ...(acknowledgeShepherd ? { acknowledgeShepherd: true } : {}) });
const NO_REASON = Symbol('no reason');
const unlink = (who: Caller, taskId: string, reportId: string, reason: unknown = 'The run was superseded', acknowledgeShepherd = false) =>
  rest(who, 'POST', `/tasks/${taskId}/report-links/${reportId}/unlink`, {
    ...(reason === NO_REASON ? {} : { reason }),
    ...(acknowledgeShepherd ? { acknowledgeShepherd: true } : {}),
  });
const listLinks = (who: Caller, taskId: string, unlinked = false) => rest(who, 'GET', `/tasks/${taskId}/report-links${unlinked ? '?include=unlinked' : ''}`);
const hint = async (who: Caller, taskId: string) => {
  const response = await rest(who, 'GET', `/tasks/${taskId}`);
  return { status: response.status, access: response.json?.task?.reportLinkAccess };
};

const booted = new Set<string>();
async function mcp(who: Caller, name: string, args: Record<string, unknown>) {
  const send = async (tool: string, toolArgs: Record<string, unknown>) => {
    const response = await fetch(origin + MCP_ROUTE_PATH, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: who.headers.Authorization },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: toolArgs } }) });
    const text = await response.text(); let json: any = null; try { json = JSON.parse(text); } catch { json = null; }
    return { status: response.status, json, text, failed: Boolean(json?.result?.isError) || Boolean(json?.error),
      content: String(json?.result?.content?.[0]?.text ?? '') };
  };
  if (!booted.has(who.id)) {
    const boot = await send('relayhall_brief_compile', { session: true });
    expect(boot.failed).toBe(false);
    booted.add(who.id);
  }
  return send(name, args);
}
const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'trl-cli-'));
/** The CLI as a subprocess. Asynchronous: the server it calls runs in this process's event loop. */
function cli(who: Caller, args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('python3', [CLI, ...args], {
      env: { PATH: process.env.PATH ?? '', HOME: cliHome, RELAYHALL_API_URL: origin, RELAYHALL_TOKEN: who.token ?? '', PYTHONUTF8: '1' } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

// ── the matrix oracle, written from the ratified rules (design E830 2.2-2.7) ─

type ActorKey = 'assignee' | 'claimantAgent' | 'shepherd' | 'verifier' | 'verifierAgent' | 'accountOwner'
  | 'main' | 'mainClaimant' | 'admin' | 'grantHolder' | 'stranger';
const ACTORS: ActorKey[] = ['assignee', 'claimantAgent', 'shepherd', 'verifier', 'verifierAgent', 'accountOwner',
  'main', 'mainClaimant', 'admin', 'grantHolder', 'stranger'];
type Basis = 'linker' | 'task-writer' | 'shepherd' | 'verifier' | 'account-owner';
/** Implementation seats: never unlink, in any state (2.3 step 1). */
const SEAT = new Set<ActorKey>(['assignee', 'claimantAgent', 'mainClaimant']);
/** Task `write` holders (2.2): claimant/Assignee, administrator, account owner/Main, grant holder. */
const WRITER = new Set<ActorKey>(['assignee', 'claimantAgent', 'accountOwner', 'main', 'mainClaimant', 'admin', 'grantHolder']);
/** The review-evidence basis (2.3 step 2): the Verifier, a verifier-agent, the account owner/Main; never a seat. */
const EVIDENCE_BASIS: Partial<Record<ActorKey, Basis>> = { verifier: 'verifier', verifierAgent: 'verifier', accountOwner: 'account-owner', main: 'account-owner' };
type Evidence = 'none' | 'attempt' | 'native-attempt' | 'handover' | 'progress' | 'supersession';
interface Outcome { status: number; code?: string; basis?: Basis }

/** A task-bound Agent is not authenticated once its bound Task is terminal (the Agent lifecycle, not this door). */
const AGENTS = new Set<ActorKey>(['claimantAgent', 'verifierAgent']);
const retired = (actor: ActorKey, state: State) => AGENTS.has(actor) && (state === 'completed' || state === 'archived');

/**
 * Design E830 2.2, 2.3 step 2 and Q3 = A give a verifier-agent link standing
 * and the review-evidence unlink basis. The AZ-A10 clause 11c cap lets a
 * verifier Agent's tasks:write buy only the verify act on its bound Task,
 * plus (review round 1, B2) the door's link and unlink on that same Task; so
 * the verifierAgent rows below are answered by the handler like every other
 * actor. Every other act stays capped (the "11c cap" describe below).
 */
const CONCEALED: Outcome = { status: 404, code: 'RESOURCE_NOT_FOUND' };

function expectedLink(actor: ActorKey, state: State): Outcome {
  if (retired(actor, state)) return { status: 401 };
  if (actor === 'stranger') return CONCEALED;
  if (state === 'completed') return EVIDENCE_BASIS[actor] ? { status: 201 } : { status: 403, code: 'TASK_REPORT_LINK_FORBIDDEN' };
  if (state === 'archived') return { status: 409, code: 'TASK_ARCHIVED' };
  return { status: 201 };
}
function expectedUnlink(actor: ActorKey, state: State, evidence: Evidence): Outcome {
  if (retired(actor, state)) return { status: 401 };
  if (actor === 'stranger') return CONCEALED;
  if (SEAT.has(actor)) return { status: 403, code: 'TASK_REPORT_UNLINK_PROTECTED' };
  if (state === 'completed') {
    return actor === 'accountOwner' || actor === 'main' ? { status: 200, basis: 'account-owner' } : { status: 403, code: 'TASK_REPORT_UNLINK_PROTECTED' };
  }
  let basis: Basis | undefined;
  if (evidence !== 'none' || state === 'review') {
    basis = EVIDENCE_BASIS[actor];
    if (!basis) return { status: 403, code: 'TASK_REPORT_UNLINK_PROTECTED' };
  } else {
    basis = WRITER.has(actor) ? 'task-writer'
      : actor === 'shepherd' ? 'shepherd'
        : actor === 'verifier' || actor === 'verifierAgent' ? 'verifier' : undefined;
    if (!basis) return { status: 403, code: 'TASK_REPORT_LINK_FORBIDDEN' };
  }
  if (state === 'archived') return { status: 409, code: 'TASK_ARCHIVED' };
  return { status: 200, basis };
}

/** A fresh Task in `state` with the cast, and the caller for `actor` on it. */
async function world(actor: ActorKey, state: State): Promise<{ taskId: string; caller: Caller }> {
  if (actor === 'claimantAgent') {
    const taskId = await makeTask(state, null, { executionServiceId: implementingConnector.serviceId });
    const caller = await agent(implementingConnector, taskId, 'implementer');
    await pool.query('UPDATE tasks SET owner_principal_id=$2 WHERE id=$1', [taskId, caller.id]);
    return { taskId, caller };
  }
  const taskId = await makeTask(state, actor === 'mainClaimant' ? main.id : assignee.id);
  switch (actor) {
    case 'assignee': return { taskId, caller: assignee };
    case 'shepherd': return { taskId, caller: shepherd };
    case 'verifier': return { taskId, caller: verifierConnector };
    case 'verifierAgent': return { taskId, caller: await agent(verifierConnector, taskId, 'verifier') };
    case 'accountOwner': return { taskId, caller: owner };
    case 'main': case 'mainClaimant': return { taskId, caller: main };
    case 'admin': return { taskId, caller: admin };
    case 'grantHolder': await grant(grantHolder.id, taskId, 'write'); return { taskId, caller: grantHolder };
    default: return { taskId, caller: stranger };
  }
}
/** Make the fixture link (T,R) evidence of record by condition (b)-(e). */
async function makeEvidence(evidence: Evidence, taskId: string): Promise<{ reportId: string }> {
  switch (evidence) {
    case 'handover': return { reportId: await report({ handover: true }) };
    case 'progress': return { reportId: await report({ progressOf: taskId }) };
    default: return { reportId: await report() };
  }
}
async function afterLinkEvidence(evidence: Evidence, taskId: string, reportId: string): Promise<void> {
  if (evidence === 'attempt') await attempt(taskId, 10, 'rejected');
  if (evidence === 'native-attempt') await nativeRequest(taskId, 10, 'rejected');
  if (evidence === 'supersession') {
    // R is the superseded end of a LIVE supersession recorded by the Verifier.
    const newer = await report({ minutesAgo: 5 });
    await seedLink(taskId, newer, { by: verifierConnector.id, minutesAgo: 5, metadata: { supersedesReportId: reportId } });
  }
}

beforeAll(async () => {
  const app = express(); app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mount: string, ...handlers: any[]) => app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers));
  app.use(apiErrorHandler);
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  owner = await human(); assignee = await human(); shepherd = await human(); admin = await human('admin');
  grantHolder = await human(); stranger = await human(); linker = await human();
  verifierParent = await human();
  verifierConnector = await connector(verifierParent, { nativeReview: true,
    scopes: [...SCOPES, 'services:read', 'services:invoke', 'telemetry:write'] });
  implementingParent = await human(); implementingConnector = await connector(implementingParent);
  main = await connector(owner, { main: true, scopes: [...SCOPES, 'reports:admin'] });
});
afterAll(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  await pool.end();
  fs.rmSync(cliHome, { recursive: true, force: true });
});

// ── 1. the matrix ───────────────────────────────────────────────────────────

interface Cell { act: 'link' | 'unlink' | 'relink'; actor: ActorKey; state: State; evidence: Evidence }
const CELLS: Cell[] = [];
for (const actor of ACTORS) {
  for (const state of STATES) {
    CELLS.push({ act: 'link', actor, state, evidence: 'none' });
    CELLS.push({ act: 'relink', actor, state, evidence: 'none' });
    CELLS.push({ act: 'unlink', actor, state, evidence: 'none' });
  }
  // Evidence of record (b)-(e), one representative each, on an in-progress
  // Task where condition (a) does not hold; (a) is the review and completed rows above.
  for (const evidence of ['attempt', 'native-attempt', 'handover', 'progress', 'supersession'] as Evidence[]) {
    CELLS.push({ act: 'unlink', actor, state: 'in-progress', evidence });
  }
}

describe('E767 the matrix: actor x state x evidence of record x act, each answered and read back', () => {
  test.each(CELLS.map(cell => [`${cell.act} ${cell.actor} ${cell.state} evidence=${cell.evidence}`, cell] as const))(
    'E767 matrix %s', async (_name, cell) => {
      const { taskId, caller } = await world(cell.actor, cell.state);
      const { reportId } = await makeEvidence(cell.evidence, taskId);
      if (cell.act === 'unlink') {
        await seedLink(taskId, reportId);
        await afterLinkEvidence(cell.evidence, taskId, reportId);
      }
      if (cell.act === 'relink') await seedUnlinked(taskId, reportId);
      const before = await rowsOf(taskId, reportId);
      const expected = cell.act === 'unlink' ? expectedUnlink(cell.actor, cell.state, cell.evidence) : expectedLink(cell.actor, cell.state);

      // The display hint the caller is shown equals what the door then does.
      const shown = await hint(caller, taskId);
      // Refused before the handler: a concealed Task or a retired Agent.
      const unreached = expected.status === 404 || expected.status === 401;
      if (expected.status === 404 || expected.status === 401) expect(shown.status).toBe(expected.status);
      else {
        expect(shown.status).toBe(200);
        if (cell.act === 'unlink') expect(shown.access.unlink[reportId]).toBe(expected.status === 200);
        else expect(shown.access.link).toBe(expected.status === 201);
      }

      const ack = Boolean(caller.token);
      const answer = cell.act === 'unlink'
        ? await unlink(caller, taskId, reportId, 'The run was superseded', ack)
        : await link(caller, taskId, reportId, ack);
      expect({ status: answer.status, code: answer.json?.code, basis: answer.json?.basis })
        .toEqual({ status: expected.status, code: expected.code, basis: expected.basis });

      const after = await rowsOf(taskId, reportId);
      const ids = await taskIdsOf(reportId);
      if (expected.status === 201) {
        // A NEW live row by the caller; any unlinked history is untouched.
        expect(answer.json.alreadyLinked).toBe(false);
        expect(after).toHaveLength(before.length + 1);
        expect(after.slice(0, before.length)).toEqual(before);
        const fresh = after.find((row: any) => !before.some((old: any) => old.id === row.id));
        expect(fresh).toMatchObject({ unlinked_at: null, unlinked_by_principal_id: null, unlink_basis: null, unlink_reason: null,
          created_by_principal_id: caller.id });
        expect(ids).toContain(taskId);
        const stream = await streamOf(taskId, reportId);
        expect(stream).toEqual([expect.objectContaining({ event_type: 'task.report_linked', provenance: 'system',
          metadata: { referenceId: fresh.id, reportId, act: cell.act === 'relink' ? 'relink' : 'link', basis: 'report-link' } })]);
        expect((await feedOf(taskId)).map((row: any) => row.name)).toEqual(['task.report_linked']);
        expect(JSON.stringify(await feedOf(taskId))).not.toContain(reportId);
        expect(await auditOf(taskId, 'task.report_link')).toEqual([expect.objectContaining({ actor_principal_id: caller.id,
          metadata: expect.objectContaining({ reportId, referenceId: fresh.id, act: cell.act === 'relink' ? 'relink' : 'link' }) })]);
      } else if (expected.status === 200) {
        expect(answer.json.unlinked).toBe(1);
        expect(after).toHaveLength(1);
        expect(after[0]).toMatchObject({ id: before[0].id, unlinked_by_principal_id: caller.id, unlink_basis: expected.basis,
          unlink_reason: 'The run was superseded', created_by_principal_id: linker.id });
        expect(after[0].unlinked_at).toBeInstanceOf(Date);
        expect(ids).not.toContain(taskId);
        expect(await streamOf(taskId, reportId)).toEqual([expect.objectContaining({ event_type: 'task.report_unlinked',
          metadata: { referenceId: before[0].id, reportId, act: 'unlink', basis: expected.basis } })]);
        expect((await feedOf(taskId)).map((row: any) => row.name)).toEqual(['task.report_unlinked']);
        expect(await auditOf(taskId, 'task.report_unlink')).toEqual([expect.objectContaining({ actor_principal_id: caller.id,
          metadata: expect.objectContaining({ reportId, basis: expected.basis, reason: 'The run was superseded' }) })]);
      } else {
        // Refused: nothing moved in either carrier, nothing recorded as an act.
        expect(after).toEqual(before);
        expect(ids.includes(taskId)).toBe(cell.act === 'unlink');
        expect(await streamOf(taskId, reportId)).toEqual([]);
        expect(await feedOf(taskId)).toEqual([]);
        // A refusal past the point stage is audited by its code; a concealed Task is not reached.
        const refusals = await auditOf(taskId, 'report_link.refused');
        if (unreached) expect(refusals).toEqual([]);
        else expect(refusals).toEqual([expect.objectContaining({ actor_principal_id: caller.id,
          metadata: { reportId, act: cell.act === 'unlink' ? 'unlink' : 'link', code: expected.code } })]);
      }
      await expectInvariants();
    });
});

// ── 2. single rules the matrix does not reach ──────────────────────────────

describe('E767 door rules beyond the matrix', () => {
  test('E767 a live link answers alreadyLinked with 200 and writes nothing', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    await seedLink(taskId, reportId);
    const before = await rowsOf(taskId, reportId);
    const again = await link(owner, taskId, reportId);
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ success: true, alreadyLinked: true });
    expect(await rowsOf(taskId, reportId)).toEqual(before);
    expect(await streamOf(taskId, reportId)).toEqual([]);
  });

  test('E767 the linker unlinks its own non-evidence link on basis linker; unlink needs a reason; a second unlink is not found', async () => {
    const taskId = await makeTask('in-progress');
    await grant(linker.id, taskId, 'read');
    const reportId = await report();
    await seedLink(taskId, reportId, { by: linker.id });
    const linkerSession = await (async () => {
      const session = await loginSessionService.mint({ principalId: linker.id });
      return { id: linker.id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` } };
    })();
    for (const reason of [NO_REASON, null, '', '   ', 'x'.repeat(2001), 42]) {
      const refused = await unlink(linkerSession, taskId, reportId, reason);
      expect(answered(refused)).toEqual({ status: 400, code: 'TASK_REPORT_UNLINK_REASON_REQUIRED' });
    }
    expect(await liveRows(taskId, reportId)).toHaveLength(1);
    const done = await unlink(linkerSession, taskId, reportId, 'x'.repeat(2000));
    expect(done.status).toBe(200);
    expect(done.json.basis).toBe('linker');
    const again = await unlink(linkerSession, taskId, reportId);
    expect(answered(again)).toEqual({ status: 404, code: 'TASK_REPORT_LINK_NOT_FOUND' });
  });

  test('E767 duplicate live rows are all marked by one unlink', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    await seedLink(taskId, reportId); await seedLink(taskId, reportId, { by: null, minutesAgo: 15 });
    const done = await unlink(shepherd, taskId, reportId);
    expect(done.status).toBe(200);
    expect(done.json.unlinked).toBe(2);
    expect(await liveRows(taskId, reportId)).toEqual([]);
    await expectInvariants();
  });

  test('E767 evidence (b) counts from the FIRST row of the pair, live or unlinked; an attempt before every row does not count', async () => {
    // First linked 40 minutes ago, unlinked; attempt 30 minutes ago; relinked 20 minutes ago.
    const taskId = await makeTask('in-progress'); const reportId = await report({ minutesAgo: 50 });
    await seedUnlinked(taskId, reportId, 40);
    await attempt(taskId, 30);
    await seedLink(taskId, reportId, { minutesAgo: 20 });
    const refused = await unlink(admin, taskId, reportId);
    expect(answered(refused)).toEqual({ status: 403, code: 'TASK_REPORT_UNLINK_PROTECTED' });
    // The same shape with the attempt before the first row is not evidence.
    const other = await makeTask('in-progress'); const second = await report({ minutesAgo: 50 });
    await attempt(other, 45);
    await seedUnlinked(other, second, 40);
    await seedLink(other, second, { minutesAgo: 20 });
    const allowed = await unlink(admin, other, second);
    expect(allowed.status).toBe(200);
    expect(allowed.json.basis).toBe('task-writer');
  });

  test('E767 a native review request before the link is not evidence; after it, it is', async () => {
    const before = await makeTask('in-progress'); const r1 = await report();
    await nativeRequest(before, 60); await seedLink(before, r1, { minutesAgo: 20 });
    expect((await unlink(admin, before, r1)).status).toBe(200);
    const after = await makeTask('in-progress'); const r2 = await report();
    await seedLink(after, r2, { minutesAgo: 20 }); await nativeRequest(after, 10);
    const refused = await unlink(admin, after, r2);
    expect(answered(refused)).toEqual({ status: 403, code: 'TASK_REPORT_UNLINK_PROTECTED' });
  });

  test('E767 another Task\'s progress Report is not evidence (d) here; this Task\'s is', async () => {
    const taskId = await makeTask('in-progress'); const elsewhere = await makeTask('in-progress');
    const foreign = await report({ progressOf: elsewhere });
    await seedLink(taskId, foreign);
    expect((await unlink(admin, taskId, foreign)).status).toBe(200);
  });

  test('E767 unlinking the superseding end lapses the supersession; the superseded end is protected while it is live', async () => {
    const taskId = await makeTask('in-progress');
    const failing = await report({ minutesAgo: 60 }); const clean = await report({ minutesAgo: 5 });
    await seedLink(taskId, failing, { minutesAgo: 50 });
    // The Verifier records the supersession through W2.
    const recorded = await rest(verifierConnector, 'POST', `/tasks/${taskId}/references`,
      { kind: 'report', targetId: clean, label: 'Evidence', metadata: { supersedesReportId: failing }, acknowledgeShepherd: true }, idem());
    expect(recorded.status).toBe(201);
    expect(await reportManager.getSupersessionLinksForTask(taskId)).toHaveLength(1);
    // Both ends are evidence of record (e): the Shepherd unlinks neither.
    for (const end of [failing, clean]) {
      const refused = await unlink(shepherd, taskId, end);
      expect(answered(refused)).toEqual({ status: 403, code: 'TASK_REPORT_UNLINK_PROTECTED' });
    }
    const lapsed = await unlink(verifierConnector, taskId, clean, 'The run was superseded', true);
    expect(lapsed.status).toBe(200);
    expect(lapsed.json.basis).toBe('verifier');
    expect(await reportManager.getSupersessionLinksForTask(taskId)).toEqual([]);
    // With the supersession lapsed, the superseded end is ordinary again.
    expect((await unlink(shepherd, taskId, failing)).status).toBe(200);
  });

  test('E767 an archived Report links and unlinks; a tombstoned Report answers REPORT_NOT_FOUND', async () => {
    const taskId = await makeTask('in-progress');
    const archived = await report({ status: 'archived' });
    expect((await link(owner, taskId, archived)).status).toBe(201);
    expect((await unlink(owner, taskId, archived)).status).toBe(200);
    const tombstoned = await report();
    await seedLink(taskId, tombstoned);
    await pool.query('UPDATE reports SET deleted_at = NOW() WHERE id = $1', [tombstoned]);
    for (const answer of [await link(owner, taskId, tombstoned), await unlink(owner, taskId, tombstoned)]) {
      expect(answered(answer)).toEqual({ status: 404, code: 'REPORT_NOT_FOUND' });
    }
  });

  test('E767 a native verdict Report is server-owned: listed, never unlinked', async () => {
    const taskId = await makeTask('completed');
    const verdict = await report();
    await pool.query('UPDATE reports SET task_ids = ARRAY[$1::uuid] WHERE id = $2', [taskId, verdict]);
    await pool.query(
      `INSERT INTO task_native_reviews(task_id,service_id,descriptor_version,verifier_principal_id,requested_by_principal_id,request_key,state,
                                       input_digest,review_scope,criteria,report_ids,verdict,finished_at)
       VALUES($1,$2,1,$3,$4,$5,'passed',$6,'{"kind":"task_final"}'::jsonb,'[]'::jsonb,'{}'::uuid[],$7::jsonb,NOW())`,
      [taskId, verifierConnector.serviceId, verifierConnector.id, owner.id, crypto.randomUUID(), hex64(), JSON.stringify({ reportId: verdict })]);
    const refused = await unlink(owner, taskId, verdict);
    expect(answered(refused)).toEqual({ status: 409, code: 'TASK_REPORT_LINK_SERVER_OWNED' });
    const listed = await listLinks(owner, taskId);
    expect(listed.json.links).toEqual([expect.objectContaining({ reportId: verdict, serverOwned: true })]);
    expect(await taskIdsOf(verdict)).toEqual([taskId]);
    await expectInvariants();
  });

  test('E767 the body shapes are closed: unknown keys and a malformed reportId are refused', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    expect((await rest(owner, 'POST', `/tasks/${taskId}/report-links`, { reportId, extra: 1 })).json.code).toBe('INVALID_REPORT_LINK');
    expect((await rest(owner, 'POST', `/tasks/${taskId}/report-links`, { reportId: 'not-a-uuid' })).json.code).toBe('INVALID_REPORT_ID');
    expect((await rest(owner, 'POST', `/tasks/${taskId}/report-links/${reportId}/unlink`, { reason: 'x', more: 1 })).json.code).toBe('INVALID_REPORT_UNLINK');
    expect((await listLinks(owner, taskId)).status).toBe(200);
    expect((await rest(owner, 'GET', `/tasks/${taskId}/report-links?include=all`)).json.code).toBe('INVALID_INCLUDE');
    expect(await rowsOf(taskId, reportId)).toEqual([]);
  });
});

// ── 3. the E762 scenarios ──────────────────────────────────────────────────

describe('E767 E762: an implementer never removes its own failing evidence', () => {
  test('E767 E762 door, W1, W3, delete and W4 all refuse the implementer; the Verifier still reads the Report on every review input', async () => {
    const taskId = await makeTask('in-progress');
    // The implementer files its failing Report and links it through W6 (its own Report).
    const failing = await report({ author: assignee.id, title: `jest: 3 tests failed ${tag()}` });
    const appended = await rest(assignee, 'POST', `/tasks/${taskId}/stream`, { content: 'ran the suite', reportId: failing }, idem());
    expect(appended.status).toBe(201);
    expect(await liveRows(taskId, failing)).toHaveLength(1);
    // The same Report also sits in the Task's legacy `links` field (the 086 mirror writes its row).
    await pool.query(`INSERT INTO task_links(task_id,type,title,url) VALUES($1,'report','Evidence',$2)`, [taskId, `/reports/${failing}`]);
    const before = await rowsOf(taskId, failing);
    expect(before.filter((row: any) => row.unlinked_at === null).length).toBeGreaterThan(0);

    // Q7: the door refuses the seat before the first review.
    const door = await unlink(assignee, taskId, failing);
    expect(answered(door)).toEqual({ status: 403, code: 'TASK_REPORT_UNLINK_PROTECTED' });
    // W1: a removal from task_ids is refused by name.
    const w1 = await rest(assignee, 'PATCH', `/reports/${failing}`, { task_ids: [] });
    expect(answered(w1)).toEqual({ status: 409, code: 'TASK_REPORT_UNLINK_ROUTE_REQUIRED' });
    // W3: a changed report set in the legacy links field is refused; the row stays live.
    const w3 = await rest(assignee, 'PATCH', `/tasks/${taskId}`, { links: [] }, idem());
    expect(answered(w3)).toEqual({ status: 409, code: 'TASK_REPORT_LINK_ROUTE_REQUIRED' });
    // An ordinary Assignee holds no Report delete authority at all (the point stage asks `admin`);
    // the Q8 refusal of a seat that does hold it is the next test.
    expect((await rest(assignee, 'DELETE', `/reports/${failing}`)).status).toBe(403);
    expect(await rowsOf(taskId, failing)).toEqual(before);
    expect(await taskIdsOf(failing)).toEqual([taskId]);
    expect((await pool.query('SELECT deleted_at FROM reports WHERE id=$1', [failing])).rows[0].deleted_at).toBeNull();

    // W4: injecting a Report into a Task the implementer holds no standing on.
    const foreign = await foreignTask();
    const title = `injected ${tag()}`;
    const w4 = await rest(assignee, 'POST', '/reports', { title, content: 'injected', task_ids: [foreign] }, idem());
    expect(answered(w4)).toEqual({ status: 409, code: 'TASK_REPORT_LINK_ROUTE_REQUIRED' });
    expect((await pool.query('SELECT count(*)::int AS n FROM reports WHERE title=$1', [title])).rows[0].n).toBe(0);

    // The Verifier still reads the failing Report on every review input.
    expect((await reportManager.getByTaskId(taskId)).map((row: any) => row.id)).toContain(failing);
    expect((await pool.query(NATIVE_REVIEW_INPUT_REPORTS_SQL, [taskId])).rows.map((row: any) => row.id)).toContain(failing);
    await pool.query("UPDATE tasks SET status='review' WHERE id=$1", [taskId]);
    const flat = await new TaskReviewerService().runReview(taskId, { dryRun: true,
      actor: { principalId: admin.id, handle: 'trl-admin', role: 'admin', scopes: ['root'], authenticated: true } });
    expect(flat.evidence.reports.map((row: any) => row.id)).toContain(failing);
    await expectInvariants();
  });

  test('E767 E762 a Main implementing the Task cannot hard-delete its own live-linked Report; after an unlink by standing both deletes succeed', async () => {
    const taskId = await makeTask('in-progress', main.id);
    const own = await report({ author: main.id });
    // The Report sits in the Main's Account: the Main holds delete (and hard delete) authority over it.
    await pool.query('UPDATE reports SET account_owner_principal_id=$2 WHERE id=$1', [own, owner.id]);
    await seedLink(taskId, own, { by: main.id });
    const hard = await rest(main, 'DELETE', `/reports/${own}?hard=true`);
    expect(answered(hard)).toEqual({ status: 409, code: 'REPORT_IS_TASK_EVIDENCE' });
    const soft = await rest(main, 'DELETE', `/reports/${own}`);
    expect(answered(soft)).toEqual({ status: 409, code: 'REPORT_IS_TASK_EVIDENCE' });
    expect(await liveRows(taskId, own)).toHaveLength(1);
    // The Shepherd holds unlink standing (the link is not evidence of record).
    expect((await unlink(shepherd, taskId, own)).status).toBe(200);
    const deleted = await rest(main, 'DELETE', `/reports/${own}?hard=true`);
    expect(deleted.status).toBe(200);
    expect((await pool.query('SELECT count(*)::int AS n FROM reports WHERE id=$1', [own])).rows[0].n).toBe(0);

    // An administrator in the Assignee seat: delete authority, no unlink standing.
    const adminAssignee = await human('admin');
    const second = await makeTask('in-progress', adminAssignee.id);
    const mine = await report({ author: adminAssignee.id });
    await seedLink(second, mine, { by: adminAssignee.id });
    expect(answered(await rest(adminAssignee, 'DELETE', `/reports/${mine}`))).toEqual({ status: 409, code: 'REPORT_IS_TASK_EVIDENCE' });
    expect(answered(await rest(adminAssignee, 'DELETE', `/reports/${mine}?hard=true`))).toEqual({ status: 409, code: 'REPORT_IS_TASK_EVIDENCE' });
    expect((await pool.query('SELECT deleted_at FROM reports WHERE id=$1', [mine])).rows[0].deleted_at).toBeNull();
    expect((await unlink(shepherd, second, mine)).status).toBe(200);
    const softDone = await rest(adminAssignee, 'DELETE', `/reports/${mine}`);
    expect(softDone.status).toBe(200);
    expect(softDone.json.mode).toBe('soft');
  });

  test('E767 Q8 a delete needs unlink standing on EVERY Task the Report is linked to', async () => {
    const first = await makeTask('in-progress'); const second = await makeTask('review');
    const shared = await report();
    await seedLink(first, shared); await seedLink(second, shared);
    // The administrator may unlink on the first (Task writer, ordinary link) but not the second (evidence by status).
    const refused = await rest(admin, 'DELETE', `/reports/${shared}`);
    expect(answered(refused)).toEqual({ status: 409, code: 'REPORT_IS_TASK_EVIDENCE' });
    expect((await unlink(verifierConnector, second, shared, 'The run was superseded', true)).status).toBe(200);
    expect((await rest(admin, 'DELETE', `/reports/${shared}`)).status).toBe(200);
  });

  test('E767 W3 with an unchanged report set leaves the report rows untouched; W5 refuses a report entry at create', async () => {
    const taskId = await makeTask('in-progress');
    const reportId = await report();
    // A legacy report link: the 086 mirror writes its reference row.
    await pool.query(`INSERT INTO task_links(task_id,type,title,url) VALUES($1,'report','Evidence',$2)`, [taskId, `/reports/${reportId}`]);
    await pool.query(`UPDATE reports SET task_ids = array_append(task_ids, $1::uuid) WHERE id = $2`, [taskId, reportId]);
    const before = await rowsOf(taskId, reportId);
    expect(before.filter((row: any) => row.unlinked_at === null).length).toBeGreaterThan(0);
    const same = await rest(owner, 'PATCH', `/tasks/${taskId}`,
      { links: [{ type: 'report', title: 'Renamed', url: `/reports/${reportId.toUpperCase()}` }, { type: 'docs', title: 'Docs', url: 'https://example.com/docs' }] }, idem());
    expect(same.status).toBe(200);
    expect(await rowsOf(taskId, reportId)).toEqual(before);
    const changed = await rest(owner, 'PATCH', `/tasks/${taskId}`, { links: [{ type: 'docs', title: 'Docs', url: 'https://example.com/docs' }] }, idem());
    expect(answered(changed)).toEqual({ status: 409, code: 'TASK_REPORT_LINK_ROUTE_REQUIRED' });
    expect(await rowsOf(taskId, reportId)).toEqual(before);

    const title = `W5 ${tag()}`;
    const w5 = await rest(owner, 'POST', '/tasks', { title, links: [{ type: 'report', title: 'Evidence', url: `/reports/${reportId}` }] }, idem());
    expect(answered(w5)).toEqual({ status: 409, code: 'TASK_REPORT_LINK_ROUTE_REQUIRED' });
    expect((await pool.query('SELECT count(*)::int AS n FROM tasks WHERE title=$1', [title])).rows[0].n).toBe(0);
    await expectInvariants();
  });
});

// ── 4. readers ──────────────────────────────────────────────────────────────

describe('E767 readers: class E and D drop an unlinked Report and keep a relinked one; class R keeps read', () => {
  let taskId: string; let kept: string; let gone: string; let relinked: string; let progressGone: string;
  beforeAll(async () => {
    taskId = await makeTask('in-progress', assignee.id, { minutesAgo: 600 });
    kept = await report({ minutesAgo: 120 }); gone = await report({ minutesAgo: 1 }); relinked = await report({ minutesAgo: 90 });
    progressGone = await report({ minutesAgo: 100, progressOf: taskId });
    for (const id of [kept, gone, relinked, progressGone]) await seedLink(taskId, id, { minutesAgo: 60 });
    expect((await unlink(shepherd, taskId, gone)).status).toBe(200);
    expect((await unlink(shepherd, taskId, relinked)).status).toBe(200);
    expect((await link(shepherd, taskId, relinked)).status).toBe(201);
    // A progress Report is evidence of record (d): the account owner unlinks it.
    expect((await unlink(owner, taskId, progressGone)).status).toBe(200);
  });
  const present = (ids: string[]) => { expect(ids).toEqual(expect.arrayContaining([kept, relinked])); expect(ids).not.toContain(gone); };

  test('E767 reader getByTaskId (flat review input)', async () => {
    present((await reportManager.getByTaskId(taskId)).map((row: any) => row.id));
  });
  test('E767 reader NATIVE_REVIEW_INPUT_REPORTS_SQL', async () => {
    present((await pool.query(NATIVE_REVIEW_INPUT_REPORTS_SQL, [taskId])).rows.map((row: any) => row.id));
  });
  test('E767 reader native review evidence references (an unlinked, then deleted Report does not block the review input)', async () => {
    const own = await makeTask('review');
    const live = await report(); const dropped = await report();
    await seedLink(own, live); await seedLink(own, dropped);
    expect((await unlink(verifierConnector, own, dropped, 'The run was superseded', true)).status).toBe(200);
    await pool.query('UPDATE reports SET deleted_at = NOW() WHERE id=$1', [dropped]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const task = (await client.query('SELECT * FROM tasks WHERE id=$1', [own])).rows[0];
      const evidence = await (nativeReviewService as any).evidence(client, task, false);
      expect(evidence.reports.map((row: any) => row.id)).toEqual([live]);
    } finally { await client.query('ROLLBACK'); client.release(); }
  });
  test('E767 reader GET /reports?taskId=', async () => {
    const listed = await rest(owner, 'GET', `/reports?taskId=${taskId}&limit=100`);
    expect(listed.status).toBe(200);
    present(listed.json.reports.map((row: any) => row.id));
  });
  test('E767 reader TaskElementService.taskReportIds and taskProgressReport', async () => {
    expect(await taskElementService.taskReportIds(taskId)).not.toContain(progressGone);
    expect(await taskElementService.taskProgressReport(taskId, progressGone)).toBeNull();
    const fresh = await report({ progressOf: taskId }); await seedLink(taskId, fresh);
    expect(await taskElementService.taskReportIds(taskId)).toContain(fresh);
    expect(await taskElementService.taskProgressReport(taskId, fresh)).not.toBeNull();
  });
  test('E767 reader listReferences (GET /tasks/{id}/references): live rows only, no unlink field', async () => {
    const listed = await rest(owner, 'GET', `/tasks/${taskId}/references`);
    expect(listed.status).toBe(200);
    const targets = listed.json.references.map((row: any) => row.target_id);
    present(targets);
    expect(targets).not.toContain(progressGone);
    const allowed = TASK_REFERENCE_PUBLIC_COLUMNS.split(',').map((column: string) => column.trim()).sort();
    for (const row of listed.json.references) expect(Object.keys(row).sort()).toEqual(allowed);
    expect(listed.text).not.toMatch(/unlink/i);
  });
  test('E767 reader TaskManagerDB.queryLinkedReports', async () => {
    present((await taskManagerDB.queryLinkedReports([taskId])).map((row: any) => row.id));
  });
  test('E767 reader TelemetryService stuck-activity SQL', async () => {
    const own = await makeTask('in-progress', assignee.id, { minutesAgo: 600 });
    const live = await report({ minutesAgo: 120 }); const dropped = await report({ minutesAgo: 90 });
    await seedLink(own, live); await seedLink(own, dropped);
    expect((await unlink(shepherd, own, dropped)).status).toBe(200);
    const activity = async (id: string) => ((await pool.query('SELECT GREATEST(created_at, COALESCE(updated_at, created_at)) AS at FROM reports WHERE id=$1', [id])).rows[0].at as Date).getTime();
    // The unlink touched the dropped Report last; activity reads the live one only.
    expect(await activity(dropped)).toBeGreaterThan(await activity(live));
    const at = (await pool.query(`SELECT ${stuckActivityAtSql('t')} AS at FROM tasks t WHERE t.id=$1`, [own])).rows[0].at as Date;
    expect(at.getTime()).toBe(await activity(live));
  });
  test('E767 reader TaskManagerDB recovery seed', async () => {
    const own = await makeTask('in-progress', implementingConnector.id, { executionServiceId: implementingConnector.serviceId });
    const older = await report({ minutesAgo: 30 }); const newer = await report({ minutesAgo: 2 });
    await seedLink(own, older); await seedLink(own, newer);
    expect((await unlink(shepherd, own, newer)).status).toBe(200);
    // The incoming assignee chain must read the Task (ruling 7440b579 R1).
    await grant(implementingConnector.id, own, 'read'); await grant(implementingParent.id, own, 'read');
    const outcome = await taskManagerDB.recoverTask(own, {
      executionServiceId: implementingConnector.serviceId,
      executionProfile: { serviceId: implementingConnector.serviceId, descriptorVersion: 1, options: {} },
      executionDescriptorVersion: 1, executionWarrantId: null, roleGrantExpiry: null, reason: 'meltdown drill',
    }, { principalId: shepherd.id, handle: 'trl-shepherd', authMethod: 'session' });
    expect(outcome.seedReportId).toBe(older);
  });
  test('E767 reader getSupersessionLinksForTask reads live rows only', async () => {
    const own = await makeTask('in-progress');
    const failing = await report({ minutesAgo: 60 }); const clean = await report({ minutesAgo: 5 });
    await seedLink(own, failing, { minutesAgo: 50 });
    await seedLink(own, clean, { by: verifierConnector.id, minutesAgo: 4, metadata: { supersedesReportId: failing } });
    expect(await reportManager.getSupersessionLinksForTask(own)).toHaveLength(1);
    expect((await unlink(verifierConnector, own, clean, 'The run was superseded', true)).status).toBe(200);
    expect(await reportManager.getSupersessionLinksForTask(own)).toEqual([]);
    expect((await link(verifierConnector, own, clean, true)).status).toBe(201);
    // A relink writes an ordinary row: the lapsed supersession does not come back by itself.
    expect(await reportManager.getSupersessionLinksForTask(own)).toEqual([]);
  });
  test('E767 class R: the access-vehicle reference set and the role-holder read arm keep read after unlink (Q9)', async () => {
    const own = await makeTask('in-progress');
    // A private Report the implementer wrote and linked itself (W6): role holders read it through the Task.
    const privateReport = await report({ author: assignee.id, visibility: 'private' });
    expect((await rest(assignee, 'POST', `/tasks/${own}/stream`, { content: 'evidence', reportId: privateReport }, idem())).status).toBe(201);
    expect((await rest(shepherd, 'GET', `/reports/${privateReport}`)).status).toBe(200);
    expect((await rest(stranger, 'GET', `/reports/${privateReport}`)).status).toBe(404);
    expect((await unlink(owner, own, privateReport)).status).toBe(200);
    expect((await accessVehicleService.referenceSet(pool, own)).map((row: any) => row.resourceId)).toContain(privateReport);
    expect((await rest(shepherd, 'GET', `/reports/${privateReport}`)).status).toBe(200);
    expect((await rest(stranger, 'GET', `/reports/${privateReport}`)).status).toBe(404);
  });
});

// ── 5. concealment ─────────────────────────────────────────────────────────

describe('E767 concealment', () => {
  test('E767 link and unlink answer an absent and an unreadable Report with identical bytes', async () => {
    const taskId = await makeTask('in-progress');
    const unreadable = await report({ author: linker.id, visibility: 'private' });
    await seedLink(taskId, unreadable, { by: null });
    const absent = crypto.randomUUID();
    const strip = (text: string, id: string) => text.split(id).join('<id>');
    const a = await link(owner, taskId, absent); const b = await link(owner, taskId, unreadable);
    expect(answered(a)).toEqual({ status: 404, code: 'REPORT_NOT_FOUND' });
    expect(strip(b.text, unreadable)).toBe(strip(a.text, absent));
    const c = await unlink(owner, taskId, absent); const d = await unlink(owner, taskId, unreadable);
    expect(answered(c)).toEqual({ status: 404, code: 'REPORT_NOT_FOUND' });
    expect(strip(d.text, unreadable)).toBe(strip(c.text, absent));
    expect(await liveRows(taskId, unreadable)).toHaveLength(1);
  });

  test('E767 an unreadable Task is concealed exactly like an absent one', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    const absent = crypto.randomUUID();
    const strip = (text: string, id: string) => text.split(id).join('<id>');
    for (const act of [(t: string) => link(stranger, t, reportId), (t: string) => unlink(stranger, t, reportId), (t: string) => listLinks(stranger, t)]) {
      const hidden = await act(taskId); const missing = await act(absent);
      expect(hidden.status).toBe(404);
      expect(strip(hidden.text, taskId)).toBe(strip(missing.text, absent));
    }
  });

  test('E767 W4 refuses an absent, an unreadable and an unlinkable Task with identical bytes, and creates nothing', async () => {
    const unreadable = await makeTask('in-progress');
    const readOnly = await makeTask('in-progress'); await grant(stranger.id, readOnly, 'read');
    const absent = crypto.randomUUID();
    const bodies: string[] = [];
    for (const target of [absent, unreadable, readOnly]) {
      const title = `W4 ${tag()}`;
      const refused = await rest(stranger, 'POST', '/reports', { title, content: 'injected', task_ids: [target] }, idem());
      expect(answered(refused)).toEqual({ status: 409, code: 'TASK_REPORT_LINK_ROUTE_REQUIRED' });
      bodies.push(refused.text);
      expect((await pool.query('SELECT count(*)::int AS n FROM reports WHERE title=$1', [title])).rows[0].n).toBe(0);
    }
    expect(new Set(bodies).size).toBe(1);
  });

  test('E767 the stream, the timeline and the unlinked count omit a Report the viewer cannot read', async () => {
    const taskId = await makeTask('in-progress');
    const viewer = await human(); await grant(viewer.id, taskId, 'read');
    const hidden = await report({ author: owner.id, visibility: 'private' });
    const shown = await report();
    for (const id of [hidden, shown]) {
      expect((await link(owner, taskId, id)).status).toBe(201);
      expect((await unlink(owner, taskId, id)).status).toBe(200);
    }
    // The owner sees every entry and both unlinked rows.
    const ownerStream = await rest(owner, 'GET', `/tasks/${taskId}/stream`);
    expect(ownerStream.text).toContain(hidden);
    expect((await listLinks(owner, taskId, true)).json.unlinkedCount).toBe(2);
    // The viewer reads the Task, not the private Report.
    expect((await rest(viewer, 'GET', `/reports/${hidden}`)).status).toBe(404);
    const stream = await rest(viewer, 'GET', `/tasks/${taskId}/stream`);
    expect(stream.status).toBe(200);
    expect(stream.text).not.toContain(hidden);
    expect(stream.json.entries.filter((entry: any) => entry.metadata?.reportId === shown).map((entry: any) => entry.event_type ?? entry.eventType))
      .toHaveLength(2);
    const timeline = await rest(viewer, 'GET', `/tasks/${taskId}/timeline`);
    expect(timeline.status).toBe(200);
    expect(timeline.text).not.toContain(hidden);
    const listed = await listLinks(viewer, taskId, true);
    expect(listed.status).toBe(200);
    expect(listed.json.unlinkedCount).toBe(1);
    expect(listed.text).not.toContain(hidden);
  });
});

// ── 6. I1/I2 after every writer ────────────────────────────────────────────

describe('E767 the AZ-A10 11c cap: a verifier-agent links and unlinks on its own Task, and nothing else changed', () => {
  const CAP = { status: 403, code: 'VERIFIER_ACT_CAP' };
  const clearHolds = (connectorId: string) => pool.query(
    `UPDATE connector_holds SET closed_at = now(), closed_how = 'reset' WHERE connector_id = $1 AND closed_at IS NULL`, [connectorId]);

  test('E767 11c a verifier-agent links and unlinks on its own Task over REST, on the verifier basis, read back', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    const va = await agent(verifierConnector, taskId, 'verifier');
    const linked = await link(va, taskId, reportId, true);
    expect([linked.status, linked.json?.alreadyLinked]).toEqual([201, false]);
    expect(await liveRows(taskId, reportId)).toEqual([expect.objectContaining({ created_by_principal_id: va.id })]);
    const unlinked = await unlink(va, taskId, reportId, 'The run was superseded', true);
    expect([unlinked.status, unlinked.json?.unlinked, unlinked.json?.basis]).toEqual([200, 1, 'linker']);
    // Evidence of record (a): in review only the review-evidence basis unlinks; the verifier-agent holds it (Q3 = A).
    const reviewTask = await makeTask('review'); const evidence = await report();
    const reviewAgent = await agent(verifierConnector, reviewTask, 'verifier');
    await seedLink(reviewTask, evidence);
    const protectedUnlink = await unlink(reviewAgent, reviewTask, evidence, 'The run was superseded', true);
    expect([protectedUnlink.status, protectedUnlink.json?.basis]).toEqual([200, 'verifier']);
    expect(await rowsOf(reviewTask, evidence)).toEqual([expect.objectContaining({ unlinked_by_principal_id: reviewAgent.id, unlink_basis: 'verifier' })]);
    await expectInvariants();
  });

  test('E767 11c a verifier-agent links and unlinks on its own Task over MCP', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    const va = await agent(verifierConnector, taskId, 'verifier');
    const linked = await mcp(va, 'relayhall_task_report_link', { task: taskId, reportId, idempotencyKey: crypto.randomUUID(), acknowledgeShepherd: true });
    expect(linked.failed).toBe(false);
    expect(await liveRows(taskId, reportId)).toEqual([expect.objectContaining({ created_by_principal_id: va.id })]);
    const unlinked = await mcp(va, 'relayhall_task_report_unlink', { task: taskId, reportId, reason: 'The run was superseded', idempotencyKey: crypto.randomUUID(), acknowledgeShepherd: true });
    expect(unlinked.failed).toBe(false);
    expect(await liveRows(taskId, reportId)).toEqual([]);
    await expectInvariants();
  });

  test('E767 11c a verifier-agent is refused link and unlink on ANOTHER Task (same Verifier) with VERIFIER_ACT_CAP over REST and MCP, nothing written', async () => {
    const own = await makeTask('in-progress'); const other = await makeTask('in-progress');
    const va = await agent(verifierConnector, own, 'verifier');
    const fresh = await report(); const linked = await report();
    await seedLink(other, linked);
    expect(answered(await link(va, other, fresh))).toEqual(CAP);
    expect(answered(await unlink(va, other, linked))).toEqual(CAP);
    const viaMcpLink = await mcp(va, 'relayhall_task_report_link', { task: other, reportId: fresh, idempotencyKey: crypto.randomUUID() });
    const viaMcpUnlink = await mcp(va, 'relayhall_task_report_unlink', { task: other, reportId: linked, reason: 'x', idempotencyKey: crypto.randomUUID() });
    expect([viaMcpLink.failed, viaMcpUnlink.failed]).toEqual([true, true]);
    expect(viaMcpLink.text).toContain('VERIFIER_ACT_CAP'); expect(viaMcpUnlink.text).toContain('VERIFIER_ACT_CAP');
    expect(await rowsOf(other, fresh)).toEqual([]);
    expect(await liveRows(other, linked)).toHaveLength(1);
    expect(await auditOf(other, 'report_link.refused')).toEqual([]);
  });

  test('E767 11c before/after table: every other tasks:write act of a verifier-agent on its own Task is still capped; only the two door writes changed', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report(); const older = await report({ minutesAgo: 60 });
    const dependency = await makeTask('todo');
    await seedLink(taskId, older, { minutesAgo: 50 });
    const va = await agent(verifierConnector, taskId, 'verifier');
    const acting = { kind: 'agent', boundTaskRole: 'verifier', boundTaskId: taskId };
    // [method, path, body, before (base d7041a70), after]; before is the 11c answer without the door exception.
    const rows: Array<[string, string, unknown, typeof CAP | { status: number }, typeof CAP | { status: number }]> = [
      ['PATCH', `/tasks/${taskId}`, { description: 'must refuse' }, CAP, CAP],
      ['POST', `/tasks/${taskId}/claim`, {}, CAP, CAP],
      ['POST', `/tasks/${taskId}/release`, {}, CAP, CAP],
      ['POST', `/tasks/${taskId}/finish`, {}, CAP, CAP],
      ['POST', `/tasks/${taskId}/native-reviews`, {}, CAP, CAP],
      ['POST', `/tasks/${taskId}/native-executions`, {}, CAP, CAP],
      ['POST', `/tasks/${taskId}/references`, { kind: 'report', targetId: reportId, label: 'Evidence' }, CAP, CAP],
      ['POST', `/tasks/${taskId}/stream`, { content: 'must refuse' }, CAP, CAP],
      ['POST', `/tasks/${taskId}/notes`, { content: 'must refuse' }, CAP, CAP],
      ['POST', `/tasks/${taskId}/subtasks`, { text: 'must refuse' }, CAP, CAP],
      ['POST', `/tasks/${taskId}/dependencies`, { dependsOn: dependency }, CAP, CAP],
      ['POST', `/tasks/${taskId}/archive`, {}, CAP, CAP],
      ['POST', `/tasks/${taskId}/reports`, { title: 'x', content: 'y' }, CAP, CAP],
      // Near misses of the door's two paths stay capped.
      ['POST', `/tasks/${taskId}/report-links/${older}`, { reason: 'x' }, CAP, CAP],
      ['POST', `/tasks/${taskId}/report-links/${older}/unlink/again`, { reason: 'x' }, CAP, CAP],
      ['PUT', `/tasks/${taskId}/report-links`, { reportId }, CAP, CAP],
      // The door's two writes: capped before, answered by the handler now.
      ['POST', `/tasks/${taskId}/report-links`, { reportId, acknowledgeShepherd: true }, CAP, { status: 201 }],
      ['POST', `/tasks/${taskId}/report-links/${older}/unlink`, { reason: 'The run was superseded', acknowledgeShepherd: true }, CAP, { status: 200 }],
    ];
    const table: Array<Record<string, unknown>> = [];
    for (const [method, routePath, body] of rows) {
      const target = pointAuthorizationTarget(method, routePath, body);
      const answer = await rest(va, method, routePath, body, idem());
      table.push({
        route: `${method} ${routePath.replace(taskId, ':id')}`,
        scope: requiredScopeFor(method, routePath),
        // The predicate itself, without and with the route: before and after.
        before: verifierTaskActAllowed(acting, target) ? 'pass' : 'cap',
        after: verifierTaskActAllowed(acting, target, { method, path: routePath }) ? 'pass' : 'cap',
        answer: answer.json?.code === 'VERIFIER_ACT_CAP' ? 'cap' : answer.status,
      });
    }
    expect(table).toEqual(rows.map(([method, routePath, , , after]) => ({
      route: `${method} ${routePath.replace(taskId, ':id')}`,
      scope: 'tasks:write',
      before: 'cap',
      after: after === CAP ? 'cap' : 'pass',
      answer: after === CAP ? 'cap' : after.status,
    })));
    // Unchanged controls: a read is not capped, the verify act still passes the cap (the verdict door), a supersession W2 is a verify act.
    expect((await rest(va, 'GET', `/tasks/${taskId}`)).status).toBe(200);
    const verdictDoor = await rest(va, 'POST', `/tasks/reviewer/${taskId}/reject`, { reason: 'test the cap only' });
    expect(verdictDoor.json?.code).not.toBe('VERIFIER_ACT_CAP');
    // A verifier Agent bound to ANOTHER Task: even the door is capped here, before and after.
    expect(verifierTaskActAllowed({ ...acting, boundTaskId: dependency }, pointAuthorizationTarget('POST', `/tasks/${taskId}/report-links`, { reportId }),
      { method: 'POST', path: `/tasks/${taskId}/report-links` })).toBe(false);
    // An implementer Agent and a non-Agent are never touched by the cap.
    expect(verifierTaskActAllowed({ ...acting, boundTaskRole: 'implementer' }, pointAuthorizationTarget('PATCH', `/tasks/${taskId}`, {}))).toBe(true);
    expect(verifierTaskActAllowed(undefined, pointAuthorizationTarget('PATCH', `/tasks/${taskId}`, {}))).toBe(true);
    await expectInvariants();
  });

  test('E767 11c the hint shows a verifier-agent its door on its own Task and it agrees with the door', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report(); const fresh = await report();
    await seedLink(taskId, reportId);
    const va = await agent(verifierConnector, taskId, 'verifier');
    const shown = await hint(va, taskId);
    expect(shown).toEqual({ status: 200, access: { link: true, unlink: { [reportId]: true } } });
    expect((await link(va, taskId, fresh, true)).status).toBe(201);
    expect((await unlink(va, taskId, reportId, 'The run was superseded', true)).status).toBe(200);
  });

  test('E767 11c a held Connector still stops its verifier-agent: 423 USAGE_HOLD on link and unlink over REST and MCP, nothing written', async () => {
    const taskId = await makeTask('in-progress'); const linked = await report(); const fresh = await report();
    await seedLink(taskId, linked);
    const va = await agent(verifierConnector, taskId, 'verifier');
    await mcp(va, 'relayhall_principal_whoami', {});
    const set = await rest(admin, 'POST', '/connector-holds/batch-set',
      { connectorIds: [verifierConnector.id], reasonCode: 'weekly-budget', reasonText: 'verifier-agent hold test' });
    expect(set.status).toBeLessThan(300);
    try {
      const a = await rest(va, 'POST', `/tasks/${taskId}/report-links`, { reportId: fresh }, idem());
      const b = await rest(va, 'POST', `/tasks/${taskId}/report-links/${linked}/unlink`, { reason: 'held' }, idem());
      expect([answered(a), answered(b)]).toEqual([{ status: 423, code: 'USAGE_HOLD' }, { status: 423, code: 'USAGE_HOLD' }]);
      const c = await mcp(va, 'relayhall_task_report_link', { task: taskId, reportId: fresh, idempotencyKey: crypto.randomUUID() });
      const d = await mcp(va, 'relayhall_task_report_unlink', { task: taskId, reportId: linked, reason: 'held', idempotencyKey: crypto.randomUUID() });
      expect([c.failed, d.failed]).toEqual([true, true]);
      expect(c.text).toContain('USAGE_HOLD'); expect(d.text).toContain('USAGE_HOLD');
      expect(await rowsOf(taskId, fresh)).toEqual([]);
      expect(await liveRows(taskId, linked)).toHaveLength(1);
    } finally {
      await clearHolds(verifierConnector.id);
    }
  });

  test('E767 11c concealment is unchanged for a verifier-agent: an absent and an unreadable Report answer identical bytes', async () => {
    const taskId = await makeTask('in-progress');
    const unreadable = await report({ author: linker.id, visibility: 'private' });
    await seedLink(taskId, unreadable, { by: null });
    const va = await agent(verifierConnector, taskId, 'verifier');
    const absent = crypto.randomUUID();
    const strip = (text: string, id: string) => text.split(id).join('<id>');
    const a = await link(va, taskId, absent); const b = await link(va, taskId, unreadable);
    expect(answered(a)).toEqual({ status: 404, code: 'REPORT_NOT_FOUND' });
    expect(strip(b.text, unreadable)).toBe(strip(a.text, absent));
    const c = await unlink(va, taskId, absent); const d = await unlink(va, taskId, unreadable);
    expect(answered(c)).toEqual({ status: 404, code: 'REPORT_NOT_FOUND' });
    expect(strip(d.text, unreadable)).toBe(strip(c.text, absent));
    expect(await liveRows(taskId, unreadable)).toHaveLength(1);
  });
});

describe('E767 path ids: the door refuses a malformed Task id and a malformed Report id like its neighbours', () => {
  test('E767 path ids a Task id prefix or a name answers 400 INVALID_TASK_ID on all three door routes; a malformed Report id 400 INVALID_REPORT_ID', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    await seedLink(taskId, reportId);
    for (const bad of [taskId.slice(0, 8), taskId.slice(0, 13), 'not-a-uuid']) {
      for (const [method, routePath, body] of [
        ['GET', `/tasks/${bad}/report-links`, undefined],
        ['POST', `/tasks/${bad}/report-links`, { reportId }],
        ['POST', `/tasks/${bad}/report-links/${reportId}/unlink`, { reason: 'x' }],
      ] as const) {
        const answer = await rest(main, method, routePath, body, idem());
        // A name-shaped id resolves no Task at the point stage (404, unchanged); a prefix reaches the guard.
        if (bad === 'not-a-uuid') expect(answer.status).toBe(404);
        else expect([routePath, answered(answer)]).toEqual([routePath, { status: 400, code: 'INVALID_TASK_ID' }]);
      }
    }
    // The neighbouring Report routes answer a malformed Report id 400 INVALID_REPORT_ID; so does the door.
    for (const bad of [reportId.slice(0, 8), 'not-a-uuid']) {
      expect(answered(await rest(main, 'POST', `/tasks/${taskId}/report-links/${bad}/unlink`, { reason: 'x' }, idem())))
        .toEqual({ status: 400, code: 'INVALID_REPORT_ID' });
      expect(answered(await rest(main, 'POST', `/tasks/${taskId}/report-links`, { reportId: bad }, idem())))
        .toEqual({ status: 400, code: 'INVALID_REPORT_ID' });
      expect(answered(await rest(main, 'GET', `/tasks/${taskId}/reports/${bad}`))).toEqual({ status: 400, code: 'INVALID_REPORT_ID' });
    }
    expect(await liveRows(taskId, reportId)).toHaveLength(1);
  });
});

describe('E767 I1 and I2 hold after every writer', () => {
  test('E767 W1 PATCH /reports task_ids adds through the door', async () => {
    const first = await makeTask('in-progress'); const second = await makeTask('in-progress');
    const reportId = await report({ author: owner.id });
    await seedLink(first, reportId);
    const added = await rest(owner, 'PATCH', `/reports/${reportId}`, { task_ids: [first, second] });
    expect(added.status).toBe(200);
    expect(await liveRows(second, reportId)).toEqual([expect.objectContaining({ created_by_principal_id: owner.id })]);
    await expectInvariants();
    // Adding to a Task the caller has no standing on is refused, nothing written.
    const foreign = await foreignTask();
    const refused = await rest(owner, 'PATCH', `/reports/${reportId}`, { task_ids: [first, second, foreign] });
    expect({ status: refused.status, code: refused.json.code }).toEqual({ status: 409, code: 'TASK_REPORT_LINK_ROUTE_REQUIRED' });
    expect(await rowsOf(foreign, reportId)).toEqual([]);
    await expectInvariants();
  });
  test('E767 W2 report References (plain and supersession) keep I1', async () => {
    const taskId = await makeTask('in-progress');
    const plain = await report(); const failing = await report({ minutesAgo: 60 }); const clean = await report({ minutesAgo: 5 });
    expect((await rest(assignee, 'POST', `/tasks/${taskId}/references`, { kind: 'report', targetId: plain, label: 'Evidence' }, idem())).status).toBe(201);
    await expectInvariants();
    await seedLink(taskId, failing, { minutesAgo: 50 });
    expect((await rest(verifierConnector, 'POST', `/tasks/${taskId}/references`,
      { kind: 'report', targetId: clean, label: 'Evidence', metadata: { supersedesReportId: failing }, acknowledgeShepherd: true }, idem())).status).toBe(201);
    expect(await taskIdsOf(clean)).toContain(taskId);
    expect((await streamOf(taskId, plain)).map((row: any) => row.metadata.basis)).toEqual(['task-reference']);
    await expectInvariants();
    // W2 checks Report read: an unreadable Report is not found.
    const hidden = await report({ visibility: 'private' });
    const refused = await rest(assignee, 'POST', `/tasks/${taskId}/references`, { kind: 'report', targetId: hidden, label: 'Evidence' }, idem());
    expect(refused.status).toBe(404);
    expect(await rowsOf(taskId, hidden)).toEqual([]);
  });
  test('E767 W4 POST /reports task_ids with standing writes both carriers', async () => {
    const taskId = await makeTask('in-progress');
    const created = await rest(owner, 'POST', '/reports', { title: `W4 ok ${tag()}`, content: 'evidence', task_ids: [taskId] }, idem());
    expect(created.status).toBe(201);
    const reportId = created.json.report.id;
    expect(await liveRows(taskId, reportId)).toHaveLength(1);
    await expectInvariants();
  });
  test('E767 W6 stream append, task Report save and finish keep I1 and I2', async () => {
    const taskId = await makeTask('in-progress');
    const own = await report({ author: assignee.id });
    expect((await rest(assignee, 'POST', `/tasks/${taskId}/stream`, { content: 'note', reportId: own }, idem())).status).toBe(201);
    await expectInvariants();
    const saved = await rest(assignee, 'POST', `/tasks/${taskId}/reports`, { title: `Progress ${tag()}`, content: 'halfway' }, idem());
    expect(saved.status).toBe(201);
    await expectInvariants();
    const finished = await rest(assignee, 'POST', `/tasks/${taskId}/finish`, { handover: 'done', report: { title: `Result ${tag()}`, content: 'all green' } });
    expect(finished.status).toBe(200);
    expect((await pool.query('SELECT status FROM tasks WHERE id=$1', [taskId])).rows[0].status).toBe('review');
    await expectInvariants();
    // W6 needs Report read on the already-in-task_ids arm: an unreadable Report linked by task_ids only is not re-linkable by a non-author.
    const hidden = await report({ visibility: 'private' });
    const other = await makeTask('in-progress');
    await seedLink(other, hidden, { by: null });
    expect((await unlink(owner, other, hidden)).status).toBe(404); // the owner cannot read it either
    await pool.query("UPDATE task_references SET unlinked_at=NOW(), unlinked_by_principal_id=$3, unlink_basis='account-owner', unlink_reason='fixture' WHERE task_id=$1 AND target_id=$2", [other, hidden, owner.id]);
    await pool.query('UPDATE reports SET task_ids = ARRAY[$1::uuid] WHERE id=$2', [other, hidden]);
    const relinked = await rest(assignee, 'POST', `/tasks/${other}/stream`, { content: 'note', reportId: hidden }, idem());
    expect(answered(relinked)).toEqual({ status: 400, code: 'REPORT_NOT_LINKABLE' });
    await pool.query('UPDATE reports SET task_ids = array_remove(task_ids, $1::uuid) WHERE id=$2', [other, hidden]);
    await expectInvariants();
  });
  test('E767 W6 on a completed Task is not exempt: a new link there needs the Verifier or the account owner', async () => {
    const taskId = await makeTask('completed');
    const own = await report({ author: assignee.id });
    const refused = await rest(assignee, 'POST', `/tasks/${taskId}/stream`, { content: 'late', reportId: own }, idem());
    expect(answered(refused)).toEqual({ status: 403, code: 'TASK_REPORT_LINK_FORBIDDEN' });
    expect(await rowsOf(taskId, own)).toEqual([]);
    await expectInvariants();
  });
  test('E767 W8 a native verdict keeps task_ids only (the I2 exception) and is server-owned', async () => {
    // The native review fixture shape: an administrator Account owns, creates and
    // shepherds the Task and is the parent of the service Verifier.
    const parent = await human('admin');
    const verifier = await connector(parent, { nativeReview: true, scopes: [...SCOPES, 'services:read', 'services:invoke', 'telemetry:write'] });
    const taskId = await makeTask('review', assignee.id, { creator: parent.id });
    await pool.query(`UPDATE tasks SET shepherd_principal_id=$2, account_owner_principal_id=$2, verifier_principal_id=$3
                       WHERE id=$1`, [taskId, parent.id, verifier.id]);
    const evidence = await report({ author: parent.id });
    await seedLink(taskId, evidence);
    const reviewPath = `/tasks/${taskId}/native-reviews`;
    const inputs = await rest(verifier, 'GET', `${reviewPath}/inputs`);
    expect({ status: inputs.status, body: inputs.json }).toMatchObject({ status: 200 });
    const created = await rest(parent, 'POST', reviewPath, { serviceId: verifier.serviceId, descriptorVersion: 1,
      requestKey: crypto.randomUUID(), expectedInputDigest: inputs.json.result.inputDigest });
    expect({ status: created.status, body: created.json }).toMatchObject({ status: 200 });
    const request = created.json.result; const token = hex64();
    expect((await rest(verifier, 'GET', `/services/${verifier.serviceId}/review-requests`)).status).toBe(200);
    expect((await rest(verifier, 'POST', `${reviewPath}/${request.id}/lease`, { leaseToken: token })).status).toBe(200);
    expect((await rest(verifier, 'POST', `${reviewPath}/${request.id}/attest`, { leaseToken: token, correlation: { session_id: 'trl' } })).status).toBe(200);
    const verdict = await rest(verifier, 'POST', `${reviewPath}/${request.id}/verdict`, { leaseToken: token, inputDigest: inputs.json.result.inputDigest,
      verdict: { summary: 'Reviewed', criteria: inputs.json.result.criteria.map((c: any) => ({ id: c.id, decision: 'pass', rationale: 'ok', evidence: inputs.json.result.reportIds })) } });
    expect({ status: verdict.status, body: verdict.json }).toMatchObject({ status: 200 });
    const verdictReport = verdict.json.result.verdict.reportId;
    expect(await taskIdsOf(verdictReport)).toContain(taskId);
    expect(await liveRows(taskId, verdictReport)).toEqual([]);
    await expectInvariants();
    const refused = await unlink(parent, taskId, verdictReport);
    expect(answered(refused)).toEqual({ status: 409, code: 'TASK_REPORT_LINK_SERVER_OWNED' });
    expect((await listLinks(parent, taskId)).json.links).toEqual(expect.arrayContaining([expect.objectContaining({ reportId: verdictReport, serverOwned: true })]));
  });

  test('E767 after an unlink and a relink I1 and I2 hold', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    expect((await link(owner, taskId, reportId)).status).toBe(201);
    expect((await unlink(owner, taskId, reportId)).status).toBe(200);
    await expectInvariants();
    expect((await link(owner, taskId, reportId)).status).toBe(201);
    expect(await rowsOf(taskId, reportId)).toHaveLength(2);
    await expectInvariants();
  });
});

// ── 7. parity: REST, MCP, CLI ──────────────────────────────────────────────

describe('E767 REST, MCP and CLI answer the same', () => {
  type Plane = 'rest' | 'mcp' | 'cli';
  const PLANES: Plane[] = ['rest', 'mcp', 'cli'];
  /** ok, the refusal text the plane printed, and the basis it reported. */
  async function act(plane: Plane, who: Caller, kind: 'link' | 'unlink', taskId: string, reportId: string): Promise<{ ok: boolean; text: string; basis?: string }> {
    const ack = Boolean(who.token);
    if (plane === 'rest') {
      const answer = kind === 'link' ? await link(who, taskId, reportId, ack) : await unlink(who, taskId, reportId, 'The run was superseded', ack);
      return { ok: answer.status < 300, text: answer.status < 300 ? '' : answer.text, basis: answer.json?.basis };
    }
    if (plane === 'mcp') {
      const answer = kind === 'link'
        ? await mcp(who, 'relayhall_task_report_link', { task: taskId, reportId, idempotencyKey: crypto.randomUUID(), ...(ack ? { acknowledgeShepherd: true } : {}) })
        : await mcp(who, 'relayhall_task_report_unlink', { task: taskId, reportId, reason: 'The run was superseded', idempotencyKey: crypto.randomUUID(), ...(ack ? { acknowledgeShepherd: true } : {}) });
      return { ok: !answer.failed, text: answer.failed ? answer.text : '', basis: /basis: ([a-z-]+)/.exec(answer.content)?.[1] };
    }
    const run = kind === 'link'
      ? await cli(who, ['task-report-link', 'add', taskId, reportId, ...(ack ? ['--acknowledge-shepherd'] : [])])
      : await cli(who, ['task-report-link', 'remove', taskId, reportId, '--reason', 'The run was superseded', ...(ack ? ['--acknowledge-shepherd'] : [])]);
    return { ok: run.status === 0, text: run.status === 0 ? '' : run.stderr + run.stdout, basis: /basis: ([a-z-]+)/.exec(run.stdout)?.[1] };
  }
  const shapes: Array<{ name: string; who: () => Caller; kind: 'link' | 'unlink'; state: State; claimant?: () => string; expected: { ok: boolean; code: string | null; basis?: string } }> = [
    { name: 'the Main links', who: () => main, kind: 'link', state: 'in-progress', expected: { ok: true, code: null } },
    { name: 'the Verifier unlinks evidence of record in review', who: () => verifierConnector, kind: 'unlink', state: 'review', expected: { ok: true, code: null, basis: 'verifier' } },
    { name: 'the Main unlinks on a completed Task', who: () => main, kind: 'unlink', state: 'completed', expected: { ok: true, code: null, basis: 'account-owner' } },
    { name: 'the implementing Connector is refused unlink', who: () => implementingConnector, kind: 'unlink', state: 'in-progress',
      claimant: () => implementingConnector.id, expected: { ok: false, code: 'TASK_REPORT_UNLINK_PROTECTED' } },
    { name: 'the Verifier is refused a link on an archived Task', who: () => verifierConnector, kind: 'link', state: 'archived', expected: { ok: false, code: 'TASK_ARCHIVED' } },
  ];
  test.each(shapes.flatMap(shape => PLANES.map(plane => [`${shape.name} over ${plane}`, shape, plane] as const)))(
    'E767 parity %s', async (_name, shape, plane) => {
      const taskId = await makeTask(shape.state, shape.claimant ? shape.claimant() : assignee.id);
      const reportId = await report();
      if (shape.kind === 'unlink') await seedLink(taskId, reportId);
      const answer = await act(plane, shape.who(), shape.kind, taskId, reportId);
      expect(answer.ok).toBe(shape.expected.ok);
      if (shape.expected.code) expect(answer.text).toContain(shape.expected.code);
      if (shape.expected.basis) expect(answer.basis).toBe(shape.expected.basis);
      const live = (await liveRows(taskId, reportId)).length;
      if (shape.kind === 'link') expect(live).toBe(shape.expected.ok ? 1 : 0);
      else expect(live).toBe(shape.expected.ok ? 0 : 1);
      await expectInvariants();
    });
  test('E767 parity the links list reads the same over REST, MCP and CLI', async () => {
    const taskId = await makeTask('in-progress'); const live = await report(); const dropped = await report();
    await seedLink(taskId, live); await seedLink(taskId, dropped);
    expect((await unlink(main, taskId, dropped, 'The run was superseded', true)).status).toBe(200);
    const restList = await listLinks(main, taskId, true);
    expect(restList.json.links.map((row: any) => row.reportId)).toEqual([live]);
    expect(restList.json.unlinked.map((row: any) => row.reportId)).toEqual([dropped]);
    const viaMcp = await mcp(main, 'relayhall_task_report_links_list', { task: taskId, includeUnlinked: true });
    expect(viaMcp.failed).toBe(false);
    expect(viaMcp.content).toContain('1 linked Report(s), 1 unlinked');
    expect(viaMcp.content).toContain(live);
    expect(viaMcp.content).toContain(`unlinked ${dropped}`);
    const viaCli = await cli(main, ['task-report-link', 'list', taskId, '--unlinked']);
    expect(viaCli.status).toBe(0);
    const parsedCli = JSON.parse(viaCli.stdout);
    expect(parsedCli.links.map((row: any) => row.reportId)).toEqual([live]);
    expect(parsedCli.unlinked.map((row: any) => row.reportId)).toEqual([dropped]);
  });
});

// ── 8. the review-time locks ───────────────────────────────────────────────

// ── 7b. the retry contract (design 2.7, migration 192) ─────────────────────

describe('E767 retry: the link door is keyed on the shared retry middleware', () => {
  const recordsFor = async (operation: string, key: string) => (await pool.query(
    'SELECT scope, replay_policy, state FROM operation_idempotency_records WHERE operation = $1 AND idempotency_key = $2', [operation, key])).rows;
  const linkRecordCount = async () => Number((await pool.query(
    "SELECT count(*)::int AS n FROM operation_idempotency_records WHERE operation IN ('task.report.link', 'task.report.unlink')")).rows[0].n);
  const keyed = (key: string) => ({ 'Idempotency-Key': key });

  test('E767 retry link: the same key and request replay the original receipt and link once; a different request with that key is IDEMPOTENCY_KEY_REUSED', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report(); const other = await report();
    const key = crypto.randomUUID();
    const first = await rest(owner, 'POST', `/tasks/${taskId}/report-links`, { reportId }, keyed(key));
    expect(first.status).toBe(201);
    const again = await rest(owner, 'POST', `/tasks/${taskId}/report-links`, { reportId }, keyed(key));
    expect({ status: again.status, replayed: again.replayed, same: again.text === first.text }).toEqual({ status: 201, replayed: 'true', same: true });
    expect(await liveRows(taskId, reportId)).toHaveLength(1);
    expect((await streamOf(taskId, reportId)).length).toBe(1);
    expect(await recordsFor('task.report.link', key)).toEqual([{ scope: expect.stringMatching(/^(cred|user):/), replay_policy: 'return', state: 'completed' }]);
    const reused = await rest(owner, 'POST', `/tasks/${taskId}/report-links`, { reportId: other }, keyed(key));
    expect(answered(reused)).toEqual({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await rowsOf(taskId, other)).toEqual([]);
    await expectInvariants();
  });

  test('E767 retry unlink: the same key and request replay the original receipt and unlink once; a changed reason with that key is IDEMPOTENCY_KEY_REUSED', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    expect((await link(owner, taskId, reportId)).status).toBe(201);
    const key = crypto.randomUUID();
    const first = await rest(owner, 'POST', `/tasks/${taskId}/report-links/${reportId}/unlink`, { reason: 'The run was superseded' }, keyed(key));
    expect(first.status).toBe(200);
    const again = await rest(owner, 'POST', `/tasks/${taskId}/report-links/${reportId}/unlink`, { reason: 'The run was superseded' }, keyed(key));
    expect({ status: again.status, replayed: again.replayed, same: again.text === first.text }).toEqual({ status: 200, replayed: 'true', same: true });
    expect((await rowsOf(taskId, reportId)).filter((row: any) => row.unlinked_at !== null)).toHaveLength(1);
    expect(await liveRows(taskId, reportId)).toEqual([]);
    expect((await streamOf(taskId, reportId)).filter((row: any) => row.event_type === 'task.report_unlinked')).toHaveLength(1);
    expect(await recordsFor('task.report.unlink', key)).toEqual([{ scope: expect.stringMatching(/^(cred|user):/), replay_policy: 'return', state: 'completed' }]);
    const reused = await rest(owner, 'POST', `/tasks/${taskId}/report-links/${reportId}/unlink`, { reason: 'A different reason' }, keyed(key));
    expect(answered(reused)).toEqual({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    // A new key is a new act: the link is already unlinked.
    const fresh = await rest(owner, 'POST', `/tasks/${taskId}/report-links/${reportId}/unlink`, { reason: 'The run was superseded' }, keyed(crypto.randomUUID()));
    expect(answered(fresh)).toEqual({ status: 404, code: 'TASK_REPORT_LINK_NOT_FOUND' });
    await expectInvariants();
  });

  test('E767 retry MCP requires the key, refuses without it before any write, and forwards it to the record', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    const unkeyedLink = await mcp(main, 'relayhall_task_report_link', { task: taskId, reportId });
    expect(unkeyedLink.failed).toBe(true);
    expect(unkeyedLink.text).toContain('idempotencyKey');
    expect(await rowsOf(taskId, reportId)).toEqual([]);
    const linkKey = crypto.randomUUID();
    expect((await mcp(main, 'relayhall_task_report_link', { task: taskId, reportId, idempotencyKey: linkKey, acknowledgeShepherd: true })).failed).toBe(false);
    expect(await recordsFor('task.report.link', linkKey)).toHaveLength(1);
    const unkeyedUnlink = await mcp(main, 'relayhall_task_report_unlink', { task: taskId, reportId, reason: 'The run was superseded' });
    expect(unkeyedUnlink.failed).toBe(true);
    expect(unkeyedUnlink.text).toContain('idempotencyKey');
    expect(await liveRows(taskId, reportId)).toHaveLength(1);
    const unlinkKey = crypto.randomUUID();
    expect((await mcp(main, 'relayhall_task_report_unlink', { task: taskId, reportId, reason: 'The run was superseded', idempotencyKey: unlinkKey, acknowledgeShepherd: true })).failed).toBe(false);
    expect(await recordsFor('task.report.unlink', unlinkKey)).toHaveLength(1);
    expect(await liveRows(taskId, reportId)).toEqual([]);
  });

  test('E767 retry CLI forwards --idempotency-key on add and remove; REST without the header stays unkeyed as on the other keyed routes', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    const addKey = `cli-${crypto.randomUUID()}`;
    expect((await cli(main, ['task-report-link', 'add', taskId, reportId, '--idempotency-key', addKey, '--acknowledge-shepherd'])).status).toBe(0);
    expect(await recordsFor('task.report.link', addKey)).toHaveLength(1);
    const removeKey = `cli-${crypto.randomUUID()}`;
    expect((await cli(main, ['task-report-link', 'remove', taskId, reportId, '--reason', 'The run was superseded', '--idempotency-key', removeKey, '--acknowledge-shepherd'])).status).toBe(0);
    expect(await recordsFor('task.report.unlink', removeKey)).toHaveLength(1);
    const before = await linkRecordCount();
    expect((await link(owner, taskId, reportId)).status).toBe(201);
    expect(await linkRecordCount()).toBe(before);
  });
});

describe('E767 the reportLinkAccess hint reads no Connector holds (the hold contract: none for an allowed route)', () => {
  test('E767 hint a Connector chain reading a Task with live links gets the hint and causes zero hold reads; its link write reads the hold once', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    expect((await link(owner, taskId, reportId)).status).toBe(201);
    const reads = jest.spyOn(connectorHoldService, 'holdsInForceForConnector');
    try {
      const read = await rest(main, 'GET', `/tasks/${taskId}`);
      expect(read.status).toBe(200);
      expect(Object.keys(read.json?.task?.reportLinkAccess ?? {}).sort()).toEqual(['link', 'unlink']);
      expect(Object.keys(read.json?.task?.reportLinkAccess?.unlink ?? {})).toEqual([reportId]);
      expect(reads).toHaveBeenCalledTimes(0);
      // Not vacuous: the spy sees the hold stage when the door itself is asked.
      const other = await report();
      const written = await rest(main, 'POST', `/tasks/${taskId}/report-links`, { reportId: other });
      expect(written.status).not.toBe(423);
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });
});

describe('E767 a running review holds the link writes, each lock by its own code', () => {
  async function holding<T>(taskId: string, work: () => Promise<T>): Promise<T> {
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))', [REVIEW_LOCK_KEY, taskId]);
      return await work();
    } finally { await holder.query('ROLLBACK'); holder.release(); }
  }
  test('E767 busy: the 135 trigger on task_references answers TASK_REVIEW_EVIDENCE_BUSY for link and unlink', async () => {
    const taskId = await makeTask('in-progress'); const fresh = await report(); const linked = await report();
    await seedLink(taskId, linked);
    await holding(taskId, async () => {
      const a = await link(owner, taskId, fresh);
      expect(answered(a)).toEqual({ status: 409, code: 'TASK_REVIEW_EVIDENCE_BUSY' });
      const b = await unlink(owner, taskId, linked);
      expect(answered(b)).toEqual({ status: 409, code: 'TASK_REVIEW_EVIDENCE_BUSY' });
    });
    expect(await rowsOf(taskId, fresh)).toEqual([]);
    expect(await liveRows(taskId, linked)).toHaveLength(1);
    expect((await auditOf(taskId, 'report_link.refused')).map((row: any) => row.metadata.code))
      .toEqual(['TASK_REVIEW_EVIDENCE_BUSY', 'TASK_REVIEW_EVIDENCE_BUSY']);
  });
  test('E767 busy: the 134 trigger on reports answers FLAT_REVIEW_EVIDENCE_BUSY (door and W1) when the Report is linked to the reviewed Task', async () => {
    const reviewed = await makeTask('review'); const other = await makeTask('in-progress');
    const reportId = await report({ author: owner.id });
    await seedLink(reviewed, reportId);
    await holding(reviewed, async () => {
      const door = await link(owner, other, reportId);
      expect(answered(door)).toEqual({ status: 409, code: 'FLAT_REVIEW_EVIDENCE_BUSY' });
      const w1 = await rest(owner, 'PATCH', `/reports/${reportId}`, { task_ids: [reviewed, other] });
      expect(answered(w1)).toEqual({ status: 409, code: 'FLAT_REVIEW_EVIDENCE_BUSY' });
      // Each trigger's own message maps to its own code.
      for (const [statement, code] of [
        [`UPDATE reports SET task_ids = task_ids WHERE id = '${reportId}'`, 'FLAT_REVIEW_EVIDENCE_BUSY'],
        [`INSERT INTO task_references(task_id,kind,target_id,label) VALUES('${reviewed}','report','${reportId}','x')`, 'TASK_REVIEW_EVIDENCE_BUSY'],
      ] as const) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const error = await client.query(statement).then(() => null, (e: any) => e);
          expect(error?.code).toBe('PZ001');
          expect(reviewBusyCode(error)).toBe(code);
        } finally { await client.query('ROLLBACK'); client.release(); }
      }
    });
    expect(await rowsOf(other, reportId)).toEqual([]);
    expect(await taskIdsOf(reportId)).toEqual([reviewed]);
  });
});

// ── B1 (re-check 302e401b): the delete locks the linked Tasks first ─────────

// No sleep is evidence here. Each pause is a real lock held by a session of
// this test, and every "it waits" is read from pg_blocking_pids.
const pidOf = async (client: any): Promise<number> => Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
/** The sessions waiting on a lock `pid` holds; returns as soon as one is seen, or [] after the bound. */
async function blockedBy(pid: number, bound = 10000): Promise<number[]> {
  const until = Date.now() + bound;
  for (;;) {
    const rows = (await pool.query(
      `SELECT a.pid FROM pg_stat_activity a WHERE a.datname = current_database() AND a.wait_event_type = 'Lock'
          AND $1::int = ANY(pg_blocking_pids(a.pid))`, [pid])).rows;
    if (rows.length > 0 || Date.now() > until) return rows.map((row: any) => Number(row.pid));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
/**
 * Every session in a wait chain rooted at `pid`: blocked by `pid`, or by a
 * session already in the chain (a second waiter on one row queues behind the
 * first). Returns once `count` are seen, or what it has after the bound.
 */
async function waitChain(pid: number, count: number, bound = 10000): Promise<number[]> {
  const until = Date.now() + bound;
  for (;;) {
    const rows = (await pool.query(
      `SELECT a.pid, pg_blocking_pids(a.pid) AS blockers FROM pg_stat_activity a
        WHERE a.datname = current_database() AND a.wait_event_type = 'Lock'`)).rows;
    const chain = new Set<number>([pid]);
    for (let grown = true; grown;) {
      grown = false;
      for (const row of rows) {
        if (!chain.has(Number(row.pid)) && (row.blockers as number[]).some((blocker) => chain.has(Number(blocker)))) {
          chain.add(Number(row.pid)); grown = true;
        }
      }
    }
    chain.delete(pid);
    if (chain.size >= count || Date.now() > until) return [...chain];
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
/** A session with an open transaction; `finish` commits or rolls back and releases it, once. */
async function session(): Promise<{ client: any; pid: number; finish: (how?: 'COMMIT' | 'ROLLBACK') => Promise<void> }> {
  const client = await pool.connect();
  await client.query('BEGIN');
  await client.query("SET LOCAL statement_timeout = '20s'");
  let open = true;
  return { client, pid: await pidOf(client), finish: async (how = 'ROLLBACK') => {
    if (!open) return; open = false;
    try { await client.query(how); } finally { client.release(); }
  } };
}
/** The door's own Task lock statement (TaskReportLinkService.taskRow). */
const TASK_LOCK = `SELECT t.id FROM tasks t LEFT JOIN task_assignments a ON a.task_id = t.id WHERE t.id = $1::uuid FOR UPDATE OF t`;
const alive = async (reportId: string) => (await pool.query('SELECT deleted_at FROM reports WHERE id=$1', [reportId])).rows[0]?.deleted_at === null;
const del = (reportId: string, hard = false) => rest(admin, 'DELETE', `/reports/${reportId}${hard ? '?hard=true' : ''}`);
const statusOf = async (taskId: string) => String((await pool.query('SELECT status FROM tasks WHERE id=$1', [taskId])).rows[0].status);

describe('E767 B1 a Report delete takes the linked Task rows first, then the Report, as link and unlink do', () => {

  test('E767 B1 a Task entering review while the delete waits for its row: the delete then sees review and refuses (soft and hard)', async () => {
    for (const hard of [false, true]) {
      const taskId = await makeTask('in-progress'); const reportId = await report();
      await seedLink(taskId, reportId);
      const mover = await session();
      try {
        // The review entry's own row write, not yet committed.
        await mover.client.query("UPDATE tasks SET status = 'review', updated_at = NOW() WHERE id = $1", [taskId]);
        const pending = del(reportId, hard);
        expect([hard, (await blockedBy(mover.pid)).length]).toEqual([hard, 1]);
        await mover.finish('COMMIT');
        expect([hard, answered(await pending)]).toEqual([hard, { status: 409, code: 'REPORT_IS_TASK_EVIDENCE' }]);
      } finally { await mover.finish(); }
      expect(await alive(reportId)).toBe(true);
      expect(await liveRows(taskId, reportId)).toHaveLength(1);
    }
  });

  test('E767 B1 a review attempt inserted while the delete waits: its foreign key holds the Task row, the delete then refuses', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    await seedLink(taskId, reportId);
    const attemptSession = await session();
    try {
      await attempt(taskId, 0, 'running', attemptSession.client);
      const pending = del(reportId);
      expect((await blockedBy(attemptSession.pid)).length).toBe(1);
      await attemptSession.finish('COMMIT');
      expect(answered(await pending)).toEqual({ status: 409, code: 'REPORT_IS_TASK_EVIDENCE' });
    } finally { await attemptSession.finish(); }
    expect(await alive(reportId)).toBe(true);
  });

  test('E767 B1 a Task completed while the delete waits: the delete then refuses a caller who is not the account owner', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    await seedLink(taskId, reportId);
    const completer = await session();
    try {
      await completer.client.query("UPDATE tasks SET status = 'completed', completed_at = NOW(), updated_at = NOW() WHERE id = $1", [taskId]);
      const pending = del(reportId, true);
      expect((await blockedBy(completer.pid)).length).toBe(1);
      await completer.finish('COMMIT');
      expect(answered(await pending)).toEqual({ status: 409, code: 'REPORT_IS_TASK_EVIDENCE' });
    } finally { await completer.finish(); }
    expect(await alive(reportId)).toBe(true);
  });

  test('E767 B1 the real review move waits for a delete that holds the Task row: the two are serialised, delete first', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    await seedLink(taskId, reportId);
    // Pause the delete AFTER its Task lock: another session holds the Report row.
    const reportHolder = await session();
    try {
      await reportHolder.client.query('SELECT id FROM reports WHERE id = $1 FOR UPDATE', [reportId]);
      const pending = del(reportId);
      const [deletePid] = await blockedBy(reportHolder.pid);
      expect(deletePid).toBeGreaterThan(0);
      const move = rest(owner, 'PATCH', `/tasks/${taskId}`, { status: 'review' });
      expect((await blockedBy(deletePid)).length).toBe(1);
      expect(await statusOf(taskId)).toBe('in-progress');
      await reportHolder.finish('COMMIT');
      expect(answered(await pending)).toEqual({ status: 200, code: undefined });
      expect((await move).status).toBe(200);
    } finally { await reportHolder.finish(); }
    expect(await alive(reportId)).toBe(false);
    expect(await statusOf(taskId)).toBe('review');
  });

  test('E767 B1 a link to another Task committed while the delete waits is seen by the re-read: the delete refuses on that Task', async () => {
    const first = await makeTask('in-progress'); const second = await makeTask('review');
    const reportId = await report();
    await seedLink(first, reportId);
    const holder = await session();
    try {
      await holder.client.query(TASK_LOCK, [first]);
      const pending = del(reportId);
      expect((await blockedBy(holder.pid)).length).toBe(1);
      // The link door locks `second`, then writes the Report: neither is held by the waiting delete.
      expect((await link(owner, second, reportId)).status).toBe(201);
      await holder.finish('COMMIT');
      expect(answered(await pending)).toEqual({ status: 409, code: 'REPORT_IS_TASK_EVIDENCE' });
    } finally { await holder.finish(); }
    expect(await alive(reportId)).toBe(true);
    expect(await liveRows(second, reportId)).toHaveLength(1);
    await expectInvariants();
  });

  test('E767 B1 the link door\'s order (Task, then Report) against a waiting delete: no lock cycle, both complete', async () => {
    const taskId = await makeTask('in-progress'); const reportId = await report();
    await seedLink(taskId, reportId);
    const door = await session();
    try {
      await door.client.query(TASK_LOCK, [taskId]);
      const pending = del(reportId);
      expect((await blockedBy(door.pid)).length).toBe(1);
      // The door's Report write: it must not wait on the delete, which holds no Report lock yet.
      const written = await door.client.query('UPDATE reports SET task_ids = task_ids WHERE id = $1', [reportId]).then(() => 'written', (e: any) => e.code);
      expect(written).toBe('written');
      await door.finish('COMMIT');
      expect(answered(await pending)).toEqual({ status: 200, code: undefined });
    } finally { await door.finish(); }
    expect(await alive(reportId)).toBe(false);
  });

  test('E767 B1 two Reports sharing two Tasks, linked in opposite orders, deleted at once: ascending Task locks, no deadlock', async () => {
    const a = await makeTask('in-progress'); const b = await makeTask('in-progress');
    const one = await report(); const two = await report();
    await seedLink(a, one, { minutesAgo: 30 }); await seedLink(b, one, { minutesAgo: 20 });
    await seedLink(b, two, { minutesAgo: 30 }); await seedLink(a, two, { minutesAgo: 20 });
    const holder = await session();
    try {
      await holder.client.query(TASK_LOCK, [a]); await holder.client.query(TASK_LOCK, [b]);
      const first = del(one); const second = del(two);
      // Both deletes wait in a chain rooted at the holder: on the fixed code they
      // queue for the same (lowest) Task; locked out of order they would each wait on a different one.
      expect(await waitChain(holder.pid, 2)).toHaveLength(2);
      await holder.finish('COMMIT');
      expect([answered(await first), answered(await second)]).toEqual([{ status: 200, code: undefined }, { status: 200, code: undefined }]);
    } finally { await holder.finish(); }
    expect([await alive(one), await alive(two)]).toEqual([false, false]);
  });

  test('E767 B1 link, unlink and delete on the same Report and on two Reports sharing two Tasks, many rounds: no 5xx, no deadlock', async () => {
    const seen: Record<string, number> = {};
    const note = (label: string, answer: { status: number; json: any }) => {
      const key = `${label} ${answer.status}${answer.json?.code ? ' ' + answer.json.code : ''}`;
      seen[key] = (seen[key] ?? 0) + 1;
      return answer.status;
    };
    for (let round = 0; round < 12; round += 1) {
      const a = await makeTask('in-progress'); const b = await makeTask('in-progress');
      const one = await report(); const two = await report(); const fresh = await report();
      await seedLink(a, one, { minutesAgo: 30 }); await seedLink(b, one, { minutesAgo: 20 });
      await seedLink(b, two, { minutesAgo: 30 }); await seedLink(a, two, { minutesAgo: 20 });
      const statuses = await Promise.all([
        del(one).then((r) => note('delete', r)),
        del(two).then((r) => note('delete', r)),
        link(owner, a, fresh).then((r) => note('link', r)),
        link(owner, b, one).then((r) => note('link-same', r)),
        unlink(owner, a, two).then((r) => note('unlink', r)),
      ]);
      expect([round, statuses.filter((status) => status >= 500)]).toEqual([round, []]);
    }
    const allowed = /^(delete (200|409 REPORT_IS_TASK_EVIDENCE|409 TASK_REVIEW_EVIDENCE_BUSY)|link 20[01]|link-same (20[01]|404 REPORT_NOT_FOUND)|unlink (200|404 (REPORT_NOT_FOUND|TASK_REPORT_LINK_NOT_FOUND)))$/;
    expect(Object.keys(seen).filter((key) => !allowed.test(key))).toEqual([]);
    await expectInvariants();
  });
});

// ── B2 (re-check c925f587): the Report-side link door locks Tasks in order ──

describe('E767 B2 the Report-side link door (POST and PATCH /reports task_ids) locks its Tasks in ascending id order', () => {
  /** Two in-progress Tasks of the owner, returned in ascending id order. */
  async function twoTasks(): Promise<[string, string]> {
    const ids = [await makeTask('in-progress'), await makeTask('in-progress')].sort();
    return [ids[0], ids[1]];
  }
  const create = (taskIds: string[], title = `B2 ${tag()}`) =>
    rest(owner, 'POST', '/reports', { title, content: 'B2 evidence', task_ids: taskIds });
  const addTasks = (reportId: string, taskIds: string[]) => rest(owner, 'PATCH', `/reports/${reportId}`, { task_ids: taskIds });
  const ownReport = () => report({ author: owner.id });
  const linkedTo = async (reportId: string) => (await taskIdsOf(reportId)).sort();

  /** Holder locks both Tasks; `first` and `second` each wait in the chain; the holder commits; both answers come back. */
  async function race<T, U>(tasks: string[], first: () => Promise<T>, second: () => Promise<U>): Promise<[T, U]> {
    const holder = await session();
    try {
      for (const taskId of tasks) await holder.client.query(TASK_LOCK, [taskId]);
      const one = first(); const two = second();
      expect(await waitChain(holder.pid, 2)).toHaveLength(2);
      await holder.finish('COMMIT');
      return [await one, await two];
    } finally { await holder.finish(); }
  }

  test('E767 B2 two Report creates naming the same two Tasks in opposite orders at once: both 201, each linked to both, no deadlock', async () => {
    const [a, b] = await twoTasks();
    const [one, two] = await race([a, b], () => create([a, b]), () => create([b, a]));
    expect([answered(one), answered(two)]).toEqual([{ status: 201, code: undefined }, { status: 201, code: undefined }]);
    expect([await linkedTo(one.json.report.id), await linkedTo(two.json.report.id)]).toEqual([[a, b], [a, b]]);
    await expectInvariants();
  });

  test('E767 B2 two Report updates adding the same two Tasks in opposite orders at once: both 200, each linked to both', async () => {
    const [a, b] = await twoTasks();
    const r1 = await ownReport(); const r2 = await ownReport();
    const [one, two] = await race([a, b], () => addTasks(r1, [a, b]), () => addTasks(r2, [b, a]));
    expect([answered(one), answered(two)]).toEqual([{ status: 200, code: undefined }, { status: 200, code: undefined }]);
    expect([await linkedTo(r1), await linkedTo(r2)]).toEqual([[a, b], [a, b]]);
    await expectInvariants();
  });

  test('E767 B2 a create and an update naming the same Tasks in opposite orders at once: both succeed', async () => {
    const [a, b] = await twoTasks();
    const existing = await ownReport();
    const [made, updated] = await race([a, b], () => create([b, a]), () => addTasks(existing, [a, b]));
    expect([answered(made), answered(updated)]).toEqual([{ status: 201, code: undefined }, { status: 200, code: undefined }]);
    expect([await linkedTo(made.json.report.id), await linkedTo(existing)]).toEqual([[a, b], [a, b]]);
  });

  test('E767 B2 a lock failure on a named Task answers the retryable TASK_REVIEW_EVIDENCE_BUSY, never TASK_REPORT_LINK_ROUTE_REQUIRED; nothing is written', async () => {
    for (const plane of ['update', 'create'] as const) {
      const [a, b] = await twoTasks();
      const target = await ownReport(); const title = `B2 forced ${tag()}`;
      // The holder takes b, the door takes a and waits for b, then the holder
      // asks for a: a real cycle. The holder's own deadlock check is pushed
      // out, so the door's check (default 1 s) finds it and the door is the victim.
      const holder = await session();
      try {
        await holder.client.query("SET LOCAL deadlock_timeout = '10s'");
        await holder.client.query(TASK_LOCK, [b]);
        const door = plane === 'update' ? addTasks(target, [b, a]) : create([b, a], title);
        expect([plane, (await blockedBy(holder.pid)).length]).toEqual([plane, 1]);
        const holderTakesA = holder.client.query(TASK_LOCK, [a]);
        expect([plane, answered(await door)]).toEqual([plane, { status: 409, code: 'TASK_REVIEW_EVIDENCE_BUSY' }]);
        await holderTakesA;
      } finally { await holder.finish(); }
      expect([plane, await linkedTo(target), await rowsOf(a, target), (await pool.query('SELECT id FROM reports WHERE title=$1', [title])).rows])
        .toEqual([plane, [], [], []]);
    }
  });

  test('E767 B2 a caller without standing gets exactly the old refusal, before any lock: an unreadable Task beside a locked one does not wait', async () => {
    const [a] = await twoTasks(); const hidden = await foreignTask();
    const target = await ownReport();
    const holder = await session();
    try {
      await holder.client.query(TASK_LOCK, [a]);
      const created = await create([a, hidden]);
      const updated = await addTasks(target, [hidden, a]);
      // Both answered while the holder still holds a: the unreadable Task was refused before any lock was taken.
      expect([answered(created), answered(updated)])
        .toEqual([{ status: 409, code: 'TASK_REPORT_LINK_ROUTE_REQUIRED' }, { status: 409, code: 'TASK_REPORT_LINK_ROUTE_REQUIRED' }]);
      expect(await blockedBy(holder.pid, 200)).toEqual([]);
    } finally { await holder.finish(); }
    // Absent and unreadable answer the same bytes.
    const absent = await create([crypto.randomUUID()]); const unreadable = await create([hidden]);
    expect(absent.text).toBe(unreadable.text);
    expect(await linkedTo(target)).toEqual([]);
  });

  test('E767 B2 Report-side multi-link, Task-side link and unlink and a delete on the same Tasks, many rounds: no 5xx, no lock-contention answer, no deadlock', async () => {
    const seen: Record<string, number> = {};
    const note = (label: string, answer: { status: number; json: any }) => {
      const key = `${label} ${answer.status}${answer.json?.code ? ' ' + answer.json.code : ''}`;
      seen[key] = (seen[key] ?? 0) + 1;
      return answer.status;
    };
    for (let round = 0; round < 12; round += 1) {
      const [a, b] = await twoTasks();
      const shared = await report(); await seedLink(a, shared, { minutesAgo: 30 }); await seedLink(b, shared, { minutesAgo: 20 });
      const sideways = await ownReport(); const loose = await report(); await seedLink(b, loose);
      const fresh = await report();
      const statuses = await Promise.all([
        create(round % 2 ? [a, b] : [b, a]).then((r) => note('create', r)),
        addTasks(sideways, round % 2 ? [b, a] : [a, b]).then((r) => note('update', r)),
        link(owner, a, fresh).then((r) => note('link', r)),
        unlink(owner, b, loose).then((r) => note('unlink', r)),
        rest(admin, 'DELETE', `/reports/${shared}`).then((r) => note('delete', r)),
      ]);
      expect([round, statuses.filter((status) => status >= 500)]).toEqual([round, []]);
    }
    const allowed = /^(create 201|update 200|link 201|unlink 200|delete (200|409 TASK_REVIEW_EVIDENCE_BUSY))$/;
    expect(Object.keys(seen).filter((key) => !allowed.test(key))).toEqual([]);
    await expectInvariants();
  });
});

// ── E767 amendment A1, class A (card 5752ccb0): the feed advisory lock is taken last ──
//
// A decide holds its approval row and its apply then emits a feed event, so it
// waits on the feed lock while holding that row. Every Task terminal writer
// therefore locks the Task's related approval rows right after its Task row and
// BEFORE its first feed emit (lockRelatedApprovalsAtTerminal), so a writer that
// holds the feed lock never waits on an approval row. No sleep is evidence below:
// every pause is a real lock held by a session of this test, every "it waits"
// is read from pg_blocking_pids.

const { stepUpService } = require('../services/StepUpService');
const { TaskReviewAttemptService, hashReviewReports } = require('../services/TaskReviewAttemptService');

const A1_REASON = 'E767 A1 drill: delete this Report through a change request, please.';
type A1Answer = { status: number; json: any; text: string };

/** File a report.delete change: the session door for a person, the bearer door for a Connector or Agent. */
function fileDelete(who: Caller, reportId: string, mode: 'soft' | 'hard' = 'soft', extra: Record<string, unknown> = {}): Promise<A1Answer> {
  const body = { targetType: 'report.delete', targetId: reportId, change: { mode }, reason: A1_REASON, ...extra };
  return who.headers.Authorization
    ? rest(who, 'POST', '/delegation/access-requests', { kind: 'change', ...body })
    : rest(who, 'POST', '/approvals/requests', body);
}
async function filedDelete(who: Caller, reportId: string, mode: 'soft' | 'hard' = 'soft', extra: Record<string, unknown> = {}): Promise<string> {
  const answer = await fileDelete(who, reportId, mode, extra);
  expect([answer.status, answer.json?.code]).toEqual([202, undefined]);
  return String(answer.json.approval.id);
}
const decideToken = async (decider: Caller, approvalId: string): Promise<string> =>
  (await stepUpService.mint(decider.id, 'approval.decide', approvalId, 'password')).token;
const approveWith = (decider: Caller, approvalId: string, stepUpToken: string) =>
  rest(decider, 'POST', `/approvals/${approvalId}/approve`, { stepUpToken });
const approvalOf = async (approvalId: string) =>
  (await pool.query('SELECT status, lapse_reason FROM approvals WHERE id=$1', [approvalId])).rows[0];
const reportStateOf = async (reportId: string): Promise<'live' | 'soft-deleted' | 'gone'> => {
  const row = (await pool.query('SELECT deleted_at FROM reports WHERE id=$1', [reportId])).rows[0];
  return row ? (row.deleted_at ? 'soft-deleted' : 'live') : 'gone';
};
let a1: Record<string, Caller>;
// The A1 cast (root and administrator deciders), at file level, so a run filtered to one A1 test still has it.
beforeAll(async () => {
  a1 = {
    rootOwner: await human('admin'), rootOther: admin, opOwner: await human('operator'), opVerifier: await human('operator'),
    opOther: await human('operator'), opSeat: await human('operator'),
  };
});

/** Pause a decide AFTER it locked its approval row: another session holds its step-up token row. */
async function pausedApprove(decider: Caller, approvalId: string, stepUp?: string) {
  const tokenValue = stepUp ?? await decideToken(decider, approvalId);
  const holder = await session();
  await holder.client.query(
    `SELECT id FROM step_up_tokens WHERE principal_id=$1 AND action='approval.decide' AND target_id::text=$2 AND consumed_at IS NULL FOR UPDATE`,
    [decider.id, approvalId]);
  const decided = approveWith(decider, approvalId, tokenValue);
  const [decidePid] = await blockedBy(holder.pid);
  expect(decidePid).toBeGreaterThan(0);
  return { decided, decidePid, release: () => holder.finish('ROLLBACK') };
}
/** A grant the assignment vehicle wrote on the Task, so the terminal detach emits a feed event before the reap. */
async function vehicleGrant(taskId: string): Promise<void> {
  const grantee = await human();
  const grantId = (await pool.query(
    `INSERT INTO grants(grantee_type,grantee_id,resource_type,resource_id,verb,granted_by_principal_id,provenance)
     VALUES('principal',$1,'task',$2,'read',$3,'assignment:grant') RETURNING id`, [grantee.id, taskId, owner.id])).rows[0].id;
  await pool.query(
    `INSERT INTO access_vehicle_links(task_id,assignee_principal_id,landed_on_principal_id,vehicle_kind,target_kind,target_id,created_by_vehicle)
     VALUES($1,$2,$2,'auto-grant','grant',$3,TRUE)`, [taskId, grantee.id, grantId]);
}
const outcome = (p: Promise<any>) => p.then(() => ({ ok: true, code: null as string | null }), (e: any) => ({ ok: false, code: String(e?.code ?? e?.message) }));

// ── the feed lock is taken last: a decide against the Task terminal writers (test 5d, class A) ──
//
// Fixtures carry NO Task dependencies, so syncDependentsReadiness locks
// nothing: the known leftover (class B, the feed lock before dependent Task
// rows) is outside these tests. Each writer runs while a decide holds its
// approval row; the writer must wait on that row BEFORE it takes the feed
// lock, so when the decide reaches the feed lock nothing it waits on waits on it.

type TerminalWriter = 'delete' | 'verdict' | 'archive' | 'finish' | 'ownerCompletion';
interface TerminalWorld { taskId: string; run: () => Promise<{ ok: boolean; code: string | null }> }

async function terminalWorld(writer: TerminalWriter): Promise<TerminalWorld> {
  if (writer === 'delete') {
    const taskId = await makeTask('in-progress');
    return { taskId, run: () => outcome(taskManagerDB.deleteTask(taskId, { principalId: admin.id, handle: 'a1-delete', authMethod: 'session' })) };
  }
  if (writer === 'verdict') {
    const taskId = await makeTask('review');
    const ledger = new TaskReviewAttemptService(pool);
    return { taskId, run: async () => {
      const rows = (await pool.query(`SELECT id, title, summary, content FROM reports WHERE $1::uuid = ANY(task_ids) AND deleted_at IS NULL ORDER BY id`, [taskId])).rows;
      const begun = await ledger.beginAttempt(await taskManagerDB.getTask(taskId), { reportDigest: hashReviewReports(rows) });
      return outcome(ledger.recordVerdict(begun.id, 'pass', [], { summary: 'E767 A1 verdict' }, undefined, false));
    } };
  }
  if (writer === 'archive') {
    const taskId = await makeTask('in-progress');
    await vehicleGrant(taskId);
    return { taskId, run: async () => {
      const answer = await rest(owner, 'PATCH', `/tasks/${taskId}`, { status: 'archived' });
      return { ok: answer.status === 200, code: answer.status === 200 ? null : `${answer.status} ${answer.json?.code}` };
    } };
  }
  if (writer === 'finish') {
    const taskId = await makeTask('in-progress');
    await pool.query(`UPDATE tasks SET verification_none=TRUE, verification_none_basis='account-control', verification_none_set_by=$2, verification_none_set_at=NOW(), verifier_principal_id=NULL WHERE id=$1`,
      [taskId, owner.id]);
    const own = await report({ author: assignee.id });
    return { taskId, run: async () => {
      const answer = await rest(assignee, 'POST', `/tasks/${taskId}/finish`, { reportId: own, handover: 'Finished; the evidence is linked.' }, idem());
      return { ok: answer.status === 200, code: answer.status === 200 ? null : `${answer.status} ${answer.json?.code}` };
    } };
  }
  // ownerCompletion: the task.owner_completion apply (completeTaskByOwnerWithin), filed and approved by
  // the administrator who owns the Task's account; the execution vehicle's detach emits a feed event.
  const ownerOp = a1.opOwner;
  const taskId = await makeTask('in-progress', assignee.id, { executionServiceId: implementingConnector.serviceId });
  await pool.query('UPDATE tasks SET account_owner_principal_id=$2 WHERE id=$1', [taskId, ownerOp.id]);
  await vehicleGrant(taskId);
  const filedCompletion = await rest(ownerOp, 'POST', '/approvals/requests', {
    targetType: 'task.owner_completion', targetId: taskId, change: { status: 'completed' }, reason: A1_REASON });
  expect([filedCompletion.status, filedCompletion.json?.code]).toEqual([202, undefined]);
  const completionId = String(filedCompletion.json.approval.id);
  const completionToken = await decideToken(ownerOp, completionId);
  return { taskId, run: async () => {
    const answer = await approveWith(ownerOp, completionId, completionToken);
    return { ok: answer.status === 200, code: answer.status === 200 ? null : `${answer.status} ${answer.json?.code}` };
  } };
}

/** One 5d case: a report.delete decide (filed with relatedTaskId) paused holding its approval row, then a Task terminal writer. */
async function feedLockLastCase(writer: TerminalWriter, linked: boolean): Promise<void> {
  const world = await terminalWorld(writer);
  const requester = await human();
  const reportId = await report({ author: requester.id });
  await grant(requester.id, world.taskId, 'read');
  if (linked) await seedLink(world.taskId, reportId);
  // The decider is root and could unlink there (in-progress, not evidence); filed with relatedTaskId = the Task.
  const approvalId = await filedDelete(requester, reportId, 'soft', { relatedTaskId: world.taskId });
  const paused = await pausedApprove(a1.rootOwner, approvalId);
  let written: Promise<{ ok: boolean; code: string | null }> | null = null;
  try {
    written = world.run();
    // The writer waits on the decide's approval row: blocked by the decide itself, before any feed lock.
    expect((await blockedBy(paused.decidePid, 20000)).length).toBe(1);
  } finally { await paused.release(); }
  const [decided, result] = await Promise.all([paused.decided, written as Promise<{ ok: boolean; code: string | null }>]);
  expect(result).toEqual({ ok: true, code: null });
  const approval = await approvalOf(approvalId);
  if (linked) {
    // The writer holds the related Task: the decide's NOWAIT answers busy, rolls back, and the writer then lapses the request.
    expect(answered(decided)).toEqual({ status: 409, code: 'TASK_REVIEW_EVIDENCE_BUSY' });
    expect([approval.status, approval.lapse_reason]).toEqual(['lapsed', 'TASK_TERMINAL']);
    expect(await reportStateOf(reportId)).toBe('live');
  } else {
    expect(answered(decided)).toEqual({ status: 200, code: undefined });
    expect(approval.status).toBe('approved');
    expect(await reportStateOf(reportId)).toBe('soft-deleted');
  }
}

describe('E767 A1 feed lock last: a decide holding its approval row against every Task terminal writer, the related Task not linked', () => {
  const CASES: Array<[string, TerminalWriter, boolean]> = ([
    ['delete', 'delete', false], ['verdict', 'verdict', false], ['archive', 'archive', false],
    ['finish of a none Task', 'finish', false], ['owner completion', 'ownerCompletion', false],
  ] as Array<[string, TerminalWriter, boolean]>).map(([name, writer, linked]) => [`${name} (Report linked to the related Task: ${linked})`, writer, linked]);
  test.each(CASES)('E767 A1 5d report.delete decide vs %s: no 40P01, both finish, deterministic', async (_name, writer, linked) => {
    await feedLockLastCase(writer, linked);
  });

  test('E767 A1 5d the class, not the coordinate: a task.archive decide (its apply emits a feed event) vs a Task delete of its related Task', async () => {
    const world = await terminalWorld('delete');
    const ownerOp = a1.opOwner;
    const target = await makeTask('in-progress');
    await pool.query('UPDATE tasks SET account_owner_principal_id=$2 WHERE id=$1', [target, ownerOp.id]);
    await grant(ownerOp.id, world.taskId, 'read');
    const filedArchive = await rest(ownerOp, 'POST', '/approvals/requests', {
      targetType: 'task.archive', targetId: target, change: { operation: 'archive', reason: 'Done with it entirely.' }, reason: A1_REASON, relatedTaskId: world.taskId });
    expect([filedArchive.status, filedArchive.json?.code]).toEqual([202, undefined]);
    const approvalId = String(filedArchive.json.approval.id);
    const paused = await pausedApprove(ownerOp, approvalId);
    let written: Promise<{ ok: boolean; code: string | null }> | null = null;
    try {
      written = world.run();
      expect((await blockedBy(paused.decidePid, 20000)).length).toBe(1);
    } finally { await paused.release(); }
    const [decided, result] = await Promise.all([paused.decided, written as Promise<{ ok: boolean; code: string | null }>]);
    expect([answered(decided), { ok: result.ok, code: result.code }]).toEqual([{ status: 200, code: undefined }, { ok: true, code: null }]);
    expect(await statusOf(target)).toBe('archived');
  });
});

// ── E767 amendment A1 (card 5752ccb0): deleting a Report through a change request ──
//
// Approving a `report.delete` change runs the direct delete's evidence check
// with the DECIDER as the caller (rule i) and refuses a requester that
// implements any live-linked Task (rule ii); both answer the direct delete's
// 409 REPORT_IS_TASK_EVIDENCE, the request stays pending and the step-up is
// not consumed. The approval path locks the linked Tasks and the Report
// NOWAIT (its approval row is held), and the Task terminal writers lock their
// related approval rows before any feed emit (feed lock last), so the two
// never wait on each other in a cycle. No sleep is evidence below: every
// pause is a real lock held by a session of this test, every "it waits" is
// read from pg_blocking_pids.

const { approvalService } = require('../services/ApprovalService');
const { taskReportLinkService } = require('../services/TaskReportLinkService');

const unspentTokens = async (decider: Caller, approvalId: string): Promise<number> => Number((await pool.query(
  `SELECT count(*)::int AS n FROM step_up_tokens WHERE principal_id=$1 AND action='approval.decide' AND target_id::text=$2 AND consumed_at IS NULL`,
  [decider.id, approvalId])).rows[0].n);
const decideRefusals = async (approvalId: string) => (await pool.query(
  `SELECT metadata FROM audit_events WHERE action='approval.decide' AND resource_type='approval' AND resource_id=$1 AND outcome='denied'
    ORDER BY occurred_at, id`, [approvalId])).rows.map((row: any) => row.metadata?.refusal);
async function grantOnReport(principalId: string, reportId: string, verb = 'admin'): Promise<void> {
  await pool.query("INSERT INTO grants(grantee_type,grantee_id,resource_type,resource_id,verb,granted_by_principal_id) VALUES('principal',$1,'report',$2,$3,$4)",
    [principalId, reportId, verb, owner.id]);
}
/** A refused apply: the code, the request still pending, the step-up unspent, the Report untouched, ONE audit row after the rollback. */
async function expectRefusedPending(answer: A1Answer, code: string, decider: Caller, approvalId: string, reportId: string, refusalsBefore: number): Promise<void> {
  expect(answered(answer)).toEqual({ status: 409, code });
  expect(answer.json).toMatchObject({ subject: 'decider' });
  expect((await approvalOf(approvalId)).status).toBe('pending');
  expect(await unspentTokens(decider, approvalId)).toBeGreaterThanOrEqual(1);
  expect(await reportStateOf(reportId)).toBe('live');
  const refusals = await decideRefusals(approvalId);
  expect(refusals.length).toBe(refusalsBefore + 1);
  expect(refusals[refusals.length - 1]).toBe(code);
}
/** A task-bound Agent whose credential also carries principals:read (the MCP filing tool's scope). */
async function agentWith(parent: Caller, taskId: string, role: 'implementer' | 'verifier', scopes: string[]): Promise<Caller> {
  const warrantId = await warrant(parent.id);
  const id = (await pool.query(
    `INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,bound_task_id,bound_task_role,minted_under_warrant_id,purpose,own_expression)
     VALUES('agent',$1,$1,'active',$2,$3,$4,$5,'Task Report link fixture agent',$6::jsonb) RETURNING id`,
    [tag(), parent.id, taskId, role, warrantId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id;
  const token = await bearer(id, parent.id, scopes);
  return { id, token, headers: { Authorization: `Bearer ${token}` } };
}
/** A Task claimed by an implementer Agent of `connectorCaller` (the claimantAgent world of the matrix). */
async function agentTask(connectorCaller: Caller, state: State = 'in-progress', scopes = SCOPES): Promise<{ taskId: string; implementer: Caller }> {
  const taskId = await makeTask(state, null, { executionServiceId: connectorCaller.serviceId });
  const implementer = await agentWith(connectorCaller, taskId, 'implementer', scopes);
  await pool.query('UPDATE tasks SET owner_principal_id=$2 WHERE id=$1', [taskId, implementer.id]);
  return { taskId, implementer };
}
/** Restrict a Task (migration 117 wants an attributed actor and reason in the same transaction). */
async function restrict(taskId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('relayhall.task_access_actor', $1, true), set_config('relayhall.task_access_reason', 'E767 A1 fixture', true)", [owner.id]);
    await client.query('UPDATE tasks SET restricted_access = TRUE WHERE id = $1', [taskId]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}
/** A Report authored by `author` and account-owned by `accountId` (the filer's owner standing). */
async function ownedReport(author: string, accountId: string, opts: { handover?: boolean } = {}): Promise<string> {
  const id = await report({ author, handover: opts.handover });
  await pool.query('UPDATE reports SET account_owner_principal_id=$2 WHERE id=$1', [id, accountId]);
  return id;
}

// The deciders of the matrix: root or an administrator on a stored login session.
// A decider who cannot read a linked Task does not exist here: every report.delete decider is root or an
// administrator, and the administrator arm reads every Task (AuthorizationService, ADMINISTRATOR_ROLES).
type DeciderKey = 'rootOwner' | 'rootOther' | 'opOwner' | 'opVerifier' | 'opOther' | 'opSeat';
const DECIDERS: DeciderKey[] = ['rootOwner', 'rootOther', 'opOwner', 'opVerifier', 'opOther', 'opSeat'];
const A1_STATES: State[] = ['todo', 'in-progress', 'review', 'completed', 'archived'];
/**
 * The ratified rules (design E830 2.3 and Q2, Q8) for a decider that is not
 * the linker: an archived Task refuses; a seat never unlinks; a completed Task admits the account
 * owner only; evidence of record (review, a handover) needs the Verifier or
 * the account owner; anything else admits a Task writer or the Verifier.
 */
function deciderMayDelete(k: DeciderKey, state: State, evidence: boolean): boolean {
  if (state === 'archived' || k === 'opSeat') return false;
  if (state === 'completed') return k === 'rootOwner' || k === 'opOwner';
  if (evidence || state === 'review') return k === 'rootOwner' || k === 'opOwner' || k === 'opVerifier';
  return true;
}
/** A fresh Task in `state` where decider `k` holds its seat, and a Report live-linked to it, filed by a fresh author. */
async function deleteWorld(k: DeciderKey, state: State, evidence: boolean): Promise<{ taskId: string; reportId: string; requester: Caller }> {
  const decider = a1[k];
  const taskId = await makeTask(state, k === 'opSeat' ? decider.id : assignee.id);
  if (k === 'rootOwner' || k === 'opOwner') await pool.query('UPDATE tasks SET account_owner_principal_id=$2 WHERE id=$1', [taskId, decider.id]);
  if (k === 'opVerifier') await pool.query('UPDATE tasks SET verifier_principal_id=$2 WHERE id=$1', [taskId, decider.id]);
  if (k === 'opOther') await grant(decider.id, taskId, 'write');
  const requester = await human();
  const reportId = await report({ author: requester.id, handover: evidence });
  await seedLink(taskId, reportId);
  if (k.startsWith('op')) await grantOnReport(decider.id, reportId);
  return { taskId, reportId, requester };
}

describe('E767 A1 approving report.delete applies the direct delete\'s evidence check, with the decider as the caller', () => {

  const PARITY: Array<[string, DeciderKey, State, boolean]> = [];
  for (const k of DECIDERS) for (const state of A1_STATES) for (const evidence of [false, true]) {
    PARITY.push([`${k} ${state} evidence=${evidence}`, k, state, evidence]);
  }
  test.each(PARITY)('E767 A1 parity soft: the approval answers exactly what a direct DELETE by the decider answers (%s)', async (_name, k, state, evidence) => {
    const decider = a1[k];
    const direct = await deleteWorld(k, state, evidence);
    const viaApproval = await deleteWorld(k, state, evidence);
    const approvalId = await filedDelete(viaApproval.requester, viaApproval.reportId);
    const stepUp = await decideToken(decider, approvalId);
    const answer = await approveWith(decider, approvalId, stepUp);
    const directAnswer = await rest(decider, 'DELETE', `/reports/${direct.reportId}`);
    const view = (a: A1Answer) => (a.status === 200 ? 'deleted' : `${a.status} ${a.json?.code}`);
    const expected = deciderMayDelete(k, state, evidence) ? 'deleted' : '409 REPORT_IS_TASK_EVIDENCE';
    expect([view(answer), view(directAnswer)]).toEqual([expected, expected]);
    if (expected === 'deleted') {
      expect((await approvalOf(approvalId)).status).toBe('approved');
      expect([await reportStateOf(viaApproval.reportId), await reportStateOf(direct.reportId)]).toEqual(['soft-deleted', 'soft-deleted']);
    } else {
      await expectRefusedPending(answer, 'REPORT_IS_TASK_EVIDENCE', decider, approvalId, viaApproval.reportId, 0);
      expect(await reportStateOf(direct.reportId)).toBe('live');
      expect(await liveRows(viaApproval.taskId, viaApproval.reportId)).toHaveLength(1);
    }
  });

  const HARD: Array<[string, DeciderKey, State]> = [];
  for (const k of ['rootOwner', 'rootOther'] as DeciderKey[]) for (const state of ['in-progress', 'review', 'completed'] as State[]) {
    HARD.push([`${k} ${state}`, k, state]);
  }
  test.each(HARD)('E767 A1 hard: a root decider\'s hard delete through approval follows the same check (%s)', async (_name, k, state) => {
    const decider = a1[k];
    const world = await deleteWorld(k, state, false);
    const approvalId = await filedDelete(world.requester, world.reportId, 'hard');
    const answer = await approveWith(decider, approvalId, await decideToken(decider, approvalId));
    if (deciderMayDelete(k, state, false)) {
      expect(answered(answer)).toEqual({ status: 200, code: undefined });
      expect(await reportStateOf(world.reportId)).toBe('gone');
    } else {
      await expectRefusedPending(answer, 'REPORT_IS_TASK_EVIDENCE', decider, approvalId, world.reportId, 0);
    }
  });

  test('E767 A1 rule (ii): a request filed by an implementer Agent, its Connector or a human claimant is refused whoever approves; a non-implementer Agent\'s is applied', async () => {
    const decider = a1.rootOwner;
    const outcomes: Record<string, string> = {};
    const run = async (label: string, setup: () => Promise<{ taskId: string; requester: Caller; reportId: string }>) => {
      const { taskId, requester, reportId } = await setup();
      await pool.query('UPDATE tasks SET account_owner_principal_id=$2 WHERE id=$1', [taskId, decider.id]);
      // Filed while the Report is not yet linked (the advisory filing check has nothing to see), linked before the decide.
      const approvalId = await filedDelete(requester, reportId);
      await seedLink(taskId, reportId);
      const answer = await approveWith(decider, approvalId, await decideToken(decider, approvalId));
      outcomes[label] = answer.status === 200 ? 'deleted' : `${answer.status} ${answer.json?.code}`;
      if (answer.status !== 200) await expectRefusedPending(answer, 'REPORT_IS_TASK_EVIDENCE', decider, approvalId, reportId, 0);
      else expect(await reportStateOf(reportId)).toBe('soft-deleted');
    };
    await run('implementer Agent', async () => {
      const { taskId, implementer } = await agentTask(implementingConnector);
      return { taskId, requester: implementer, reportId: await ownedReport(implementer.id, implementingParent.id) };
    });
    await run('its Connector', async () => {
      const { taskId } = await agentTask(implementingConnector);
      return { taskId, requester: implementingConnector, reportId: await ownedReport(implementingConnector.id, implementingParent.id) };
    });
    await run('human claimant', async () => {
      const taskId = await makeTask('in-progress', assignee.id);
      return { taskId, requester: assignee, reportId: await ownedReport(assignee.id, assignee.id) };
    });
    await run('non-implementer Agent', async () => {
      const taskId = await makeTask('in-progress');
      const elsewhere = await makeTask('in-progress');
      const other = await agent(verifierConnector, elsewhere, 'implementer');
      return { taskId, requester: other, reportId: await ownedReport(other.id, verifierParent.id) };
    });
    expect(outcomes).toEqual({
      'implementer Agent': '409 REPORT_IS_TASK_EVIDENCE', 'its Connector': '409 REPORT_IS_TASK_EVIDENCE',
      'human claimant': '409 REPORT_IS_TASK_EVIDENCE', 'non-implementer Agent': 'deleted',
    });
  });

  // Rule (ii) reads EVERY live-linked Task, not the first: the requester's seat is on one Task of two, on the higher id
  // (the one a check of the first linked Task would never reach) and on the lower. Once the seat is cleared, the SAME
  // pending request with the SAME unspent step-up is applied, so the seat was the only refusal.
  test.each([['higher', 1], ['lower', 0]] as Array<[string, number]>)('E767 A1 rule (ii) on two linked Tasks: a human claimant of only the %s-id Task is refused at apply; with the seat cleared the same request applies', async (_position, seatIndex) => {
    const decider = a1.rootOwner;
    const claimant = await human();
    const tasks = [await makeTask('in-progress', null), await makeTask('in-progress', null)]
      .map((id) => id.toLowerCase()).sort();
    const seat = tasks[seatIndex];
    await pool.query('UPDATE tasks SET owner_principal_id=$2 WHERE id=$1', [seat, claimant.id]);
    for (const taskId of tasks) await pool.query('UPDATE tasks SET account_owner_principal_id=$2 WHERE id=$1', [taskId, decider.id]);
    const reportId = await ownedReport(claimant.id, claimant.id);
    // Filed while the Report is not yet linked (the advisory filing check has nothing to see), linked to both before the decide.
    const approvalId = await filedDelete(claimant, reportId);
    for (const taskId of tasks) await seedLink(taskId, reportId);
    const stepUp = await decideToken(decider, approvalId);
    await expectRefusedPending(await approveWith(decider, approvalId, stepUp), 'REPORT_IS_TASK_EVIDENCE', decider, approvalId, reportId, 0);
    for (const taskId of tasks) expect(await liveRows(taskId, reportId)).toHaveLength(1);
    await pool.query('UPDATE tasks SET owner_principal_id=NULL WHERE id=$1', [seat]);
    expect(answered(await approveWith(decider, approvalId, stepUp))).toEqual({ status: 200, code: undefined });
    expect([(await approvalOf(approvalId)).status, await reportStateOf(reportId)]).toEqual(['approved', 'soft-deleted']);
  });

  test('E767 A1 E762: an implementer files a delete of its own live-linked Report: refused at filing (REST, preview, MCP); unreadable: filed, refused at apply, approved after an unlink', async () => {
    const mcpConnector = await connector(implementingParent, { scopes: [...SCOPES, 'principals:read'] });
    const { taskId, implementer } = await agentTask(mcpConnector, 'in-progress', [...SCOPES, 'principals:read']);
    const reportId = await ownedReport(implementer.id, implementingParent.id);
    await seedLink(taskId, reportId);
    for (const mode of ['soft', 'hard'] as const) {
      expect([mode, answered(await fileDelete(implementer, reportId, mode))]).toEqual([mode, { status: 409, code: 'REPORT_IS_TASK_EVIDENCE' }]);
    }
    const preview = await rest(implementer, 'GET', `/delegation/access-requests/preview?targetType=report.delete&targetId=${reportId}`);
    expect(preview.status).toBe(200);
    expect(preview.json.refused).toEqual([{ targetType: 'report.delete', code: 'REPORT_IS_TASK_EVIDENCE' }]);
    const viaMcp = await mcp(implementer, 'relayhall_access_request', {
      action: 'file', kind: 'change', targetType: 'report.delete', targetId: reportId, change: { mode: 'soft' }, reason: A1_REASON });
    expect(viaMcp.failed).toBe(true);
    expect(viaMcp.text).toContain('REPORT_IS_TASK_EVIDENCE');
    const changeFile = path.join(cliHome, `a1-change-${RUN}.json`);
    fs.writeFileSync(changeFile, JSON.stringify({ mode: 'soft' }));
    const viaCli = await cli(implementer, ['access-request', 'file', '--kind', 'change', '--target-type', 'report.delete',
      '--target-id', reportId, '--change-file', changeFile, '--reason', A1_REASON]);
    expect(viaCli.status).not.toBe(0);
    expect(viaCli.stdout + viaCli.stderr).toContain('REPORT_IS_TASK_EVIDENCE');
    expect(await approvalsFiledBy(implementer.id)).toBe(0);

    // A seat on a Task the filer CANNOT read: the filing sees nothing (section 4), the apply refuses (rule ii).
    const hidden = await makeTask('in-progress');
    const seatConnector = await connector(implementingParent);
    await pool.query('UPDATE tasks SET execution_service_id=$2, execution_descriptor_version=1, execution_profile=$3::jsonb WHERE id=$1',
      [hidden, seatConnector.serviceId, JSON.stringify({ serviceId: seatConnector.serviceId, descriptorVersion: 1, options: {} })]);
    await restrict(hidden);
    const hiddenAgent = await agent(seatConnector, hidden, 'implementer');
    await pool.query('UPDATE tasks SET owner_principal_id=$2, account_owner_principal_id=$3 WHERE id=$1', [hidden, hiddenAgent.id, a1.rootOwner.id]);
    const hiddenReport = await ownedReport(seatConnector.id, implementingParent.id);
    await seedLink(hidden, hiddenReport);
    const seatActor = { authenticated: true, principalId: seatConnector.id, handle: 'seat', role: 'user', scopes: SCOPES };
    expect((await require('../services/AuthorizationRepository').authorizationRepository
      .authorizedIds(seatActor, 'task', [hidden], 'read')).has(hidden)).toBe(false);
    const approvalId = await filedDelete(seatConnector, hiddenReport);
    const stepUp = await decideToken(a1.rootOwner, approvalId);
    await expectRefusedPending(await approveWith(a1.rootOwner, approvalId, stepUp), 'REPORT_IS_TASK_EVIDENCE', a1.rootOwner, approvalId, hiddenReport, 0);
    // The account owner unlinks with a reason; the SAME pending request, with the SAME unspent step-up, is approved and deletes.
    expect(answered(await unlink(a1.rootOwner, hidden, hiddenReport, 'Not this Task\'s evidence'))).toEqual({ status: 200, code: undefined });
    expect(answered(await approveWith(a1.rootOwner, approvalId, stepUp))).toEqual({ status: 200, code: undefined });
    expect(await reportStateOf(hiddenReport)).toBe('soft-deleted');
    expect((await approvalOf(approvalId)).status).toBe('approved');
  });

  test('E767 A1 fail closed: a decide without the deciding session\'s facts, or with a null principal, is refused, never decided by a made-up actor', async () => {
    const decider = a1.rootOwner;
    const decide = async (approvalId: string, deciderRequest: unknown) => approvalService.decide({
      approvalId, decision: 'approve', deciderPrincipalId: decider.id, stepUpToken: await decideToken(decider, approvalId),
      deciderViewer: { principalId: decider.id, isRoot: true, administratorOk: true, authMethod: 'session' },
      deciderRequest, deciderScopes: ['root'],
    }, { principalId: decider.id, handle: 'a1-fail-closed', authMethod: 'session' }).then(() => ({ code: 'APPLIED' }), (e: any) => ({ code: e?.code }));
    const linked = await deleteWorld('rootOwner', 'in-progress', false);
    await pool.query('UPDATE tasks SET account_owner_principal_id=$2 WHERE id=$1', [linked.taskId, decider.id]);
    const linkedApproval = await filedDelete(linked.requester, linked.reportId);
    const full = { authenticated: true, principalId: decider.id, handle: 'root', role: 'admin', scopes: ['root'] };
    expect(await decide(linkedApproval, undefined)).toEqual({ code: 'REPORT_IS_TASK_EVIDENCE' });
    expect(await decide(linkedApproval, { authorization: full, principalId: null, handle: 'root', authMethod: 'session', scopes: ['root'], sessionId: null, credentialId: null })).toEqual({ code: 'REPORT_IS_TASK_EVIDENCE' });
    expect((await approvalOf(linkedApproval)).status).toBe('pending');
    expect(await reportStateOf(linked.reportId)).toBe('live');
    // An unlinked Report has nothing to check, and is still never applied without the decider's own facts.
    const requester = await human();
    const unlinked = await report({ author: requester.id });
    const unlinkedApproval = await filedDelete(requester, unlinked);
    expect(['DECIDER_CEILING_EXCEEDED', 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']).toContain((await decide(unlinkedApproval, undefined)).code);
    expect(await decide(unlinkedApproval, { authorization: full, principalId: null, handle: 'root', authMethod: 'session', scopes: ['root'], sessionId: null, credentialId: null }))
      .toEqual({ code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
    expect([(await approvalOf(unlinkedApproval)).status, await reportStateOf(unlinked)]).toEqual(['pending', 'live']);
  });

  test('E767 A1 concealment: the filing answers a seat on an unreadable Task exactly as an unlinked Report; refusals are identical for a readable and an unreadable linked Task', async () => {
    // Previews (the filing's own evaluation, writing nothing): identical bytes.
    const seatConnector = await connector(implementingParent);
    const hidden = await makeTask('in-progress');
    await pool.query('UPDATE tasks SET execution_service_id=$2, execution_descriptor_version=1, execution_profile=$3::jsonb WHERE id=$1',
      [hidden, seatConnector.serviceId, JSON.stringify({ serviceId: seatConnector.serviceId, descriptorVersion: 1, options: {} })]);
    await restrict(hidden);
    const hiddenAgent = await agent(seatConnector, hidden, 'implementer');
    await pool.query('UPDATE tasks SET owner_principal_id=$2 WHERE id=$1', [hidden, hiddenAgent.id]);
    const seatReport = await ownedReport(seatConnector.id, implementingParent.id);
    await seedLink(hidden, seatReport);
    const plainReport = await ownedReport(seatConnector.id, implementingParent.id);
    const previewOf = (reportId: string) => rest(seatConnector, 'GET', `/delegation/access-requests/preview?targetType=report.delete&targetId=${reportId}`);
    const [seatPreview, plainPreview] = [await previewOf(seatReport), await previewOf(plainReport)];
    expect(seatPreview.status).toBe(200);
    expect(seatPreview.text).toBe(plainPreview.text);
    expect([(await fileDelete(seatConnector, seatReport)).status, (await fileDelete(seatConnector, plainReport)).status]).toEqual([202, 202]);
    // Every decider reads every Task (root or an administrator), so the apply's concealment is that the refusal names
    // no Task and reads the same whichever rule refused it: the decider's standing (i) on a Task in review, or the
    // requester's seat (ii) on a Task the decider could unlink.
    const decider = a1.opOther;
    const inReview = await makeTask('review');
    const reviewRequester = await human();
    const reviewReport = await report({ author: reviewRequester.id });
    await seedLink(inReview, reviewReport); await grantOnReport(decider.id, reviewReport);
    const reviewApproval = await filedDelete(reviewRequester, reviewReport);
    const byStanding = await approveWith(decider, reviewApproval, await decideToken(decider, reviewApproval));
    const { taskId: seatTask, implementer } = await agentTask(implementingConnector);
    const seatOwned = await ownedReport(implementer.id, implementingParent.id);
    const seatApproval = await filedDelete(implementer, seatOwned);
    await seedLink(seatTask, seatOwned); await grantOnReport(decider.id, seatOwned);
    const bySeat = await approveWith(decider, seatApproval, await decideToken(decider, seatApproval));
    expect([answered(byStanding), answered(bySeat)]).toEqual([{ status: 409, code: 'REPORT_IS_TASK_EVIDENCE' }, { status: 409, code: 'REPORT_IS_TASK_EVIDENCE' }]);
    expect(byStanding.text).toBe(bySeat.text);
    for (const id of [inReview, seatTask, implementer.id]) expect(byStanding.text).not.toContain(id);
  });

  test('E767 A1 the hub hint reportDeleteEvidence {blocked} is one bit for THIS decider, no Task named', async () => {
    const hintFor = async (decider: Caller, approvalId: string) => {
      const hub = await rest(decider, 'GET', '/approvals?view=hub&kind=change');
      expect(hub.status).toBe(200);
      const item = hub.json.approvals.find((row: any) => row.id === approvalId);
      return item?.reportDeleteEvidence;
    };
    const cell = async (k: DeciderKey, state: State, evidence: boolean) => {
      const world = await deleteWorld(k, state, evidence);
      return { ...world, approvalId: await filedDelete(world.requester, world.reportId) };
    };
    const blocked = await cell('opOther', 'review', false);
    expect(await hintFor(a1.opOther, blocked.approvalId)).toEqual({ blocked: true });
    const allowed = await cell('rootOwner', 'in-progress', false);
    expect(await hintFor(a1.rootOwner, allowed.approvalId)).toEqual({ blocked: false });
    const item = (await rest(a1.opOther, 'GET', '/approvals?view=hub&kind=change')).json.approvals.find((row: any) => row.id === blocked.approvalId);
    expect(Object.keys(item.reportDeleteEvidence)).toEqual(['blocked']);
    expect(JSON.stringify(item.reportDeleteEvidence)).not.toContain(blocked.taskId);
    // A seat requester on a Task the decider reads: blocked; the requester's own view carries no hint.
    const { taskId, implementer } = await agentTask(implementingConnector);
    await pool.query('UPDATE tasks SET account_owner_principal_id=$2 WHERE id=$1', [taskId, a1.rootOwner.id]);
    const seatReport = await ownedReport(implementer.id, implementingParent.id);
    const seatApproval = await filedDelete(implementer, seatReport);
    await seedLink(taskId, seatReport);
    expect(await hintFor(a1.rootOwner, seatApproval)).toEqual({ blocked: true });
    const mine = await rest(blocked.requester, 'GET', '/approvals?view=hub&kind=change');
    expect(mine.json.approvals.find((row: any) => row.id === blocked.approvalId)?.reportDeleteEvidence).toBeUndefined();
  });
});

async function approvalsFiledBy(principalId: string): Promise<number> {
  return Number((await pool.query(`SELECT count(*)::int AS n FROM approvals WHERE requester_principal_id=$1 AND target_type='report.delete'`, [principalId])).rows[0].n);
}

/**
 * Run a decide while `holder` holds a row the decide needs. pg_blocking_pids is read for the whole decide: a session
 * waiting on the holder is the decide, queued on that row (the approval path must never wait: it locks NOWAIT). If one
 * is seen the holder rolls back so the decide can finish, and the caller's assertion on `waited` fails.
 */
async function decideBeside(holder: { pid: number; finish: (how?: 'COMMIT' | 'ROLLBACK') => Promise<void> },
  decide: () => Promise<A1Answer>): Promise<{ answer: A1Answer; waited: number[] }> {
  const waited: number[] = [];
  let settled = false;
  const decided = decide().finally(() => { settled = true; });
  while (!settled && waited.length === 0) waited.push(...await blockedBy(holder.pid, 0));
  if (waited.length > 0) await holder.finish('ROLLBACK');
  return { answer: await decided, waited };
}

// ── races on the approval path (section 8 test 5) ───────────────────────────
describe('E767 A1 races: the approval path locks NOWAIT and never forms a lock cycle', () => {
  test('E767 A1 race a: a review move holds the Task row: the decide answers busy at once, pending; after the move commits a retry refuses', async () => {
    const world = await deleteWorld('rootOther', 'in-progress', false);
    const approvalId = await filedDelete(world.requester, world.reportId);
    const stepUp = await decideToken(admin, approvalId);
    const mover = await session();
    try {
      await mover.client.query("UPDATE tasks SET status = 'review', updated_at = NOW() WHERE id = $1", [world.taskId]);
      const { answer, waited } = await decideBeside(mover, () => approveWith(admin, approvalId, stepUp));
      expect(waited).toEqual([]);
      await expectRefusedPending(answer, 'TASK_REVIEW_EVIDENCE_BUSY', admin, approvalId, world.reportId, 0);
      await mover.finish('COMMIT');
    } finally { await mover.finish(); }
    await expectRefusedPending(await approveWith(admin, approvalId, stepUp), 'REPORT_IS_TASK_EVIDENCE', admin, approvalId, world.reportId, 1);
  });

  test('E767 A1 race b: a review attempt being inserted (KEY SHARE on the Task row): busy, then refused', async () => {
    const world = await deleteWorld('rootOther', 'in-progress', false);
    const approvalId = await filedDelete(world.requester, world.reportId);
    const stepUp = await decideToken(admin, approvalId);
    const attemptSession = await session();
    try {
      await attempt(world.taskId, 0, 'running', attemptSession.client);
      const { answer, waited } = await decideBeside(attemptSession, () => approveWith(admin, approvalId, stepUp));
      expect(waited).toEqual([]);
      await expectRefusedPending(answer, 'TASK_REVIEW_EVIDENCE_BUSY', admin, approvalId, world.reportId, 0);
      await attemptSession.finish('COMMIT');
    } finally { await attemptSession.finish(); }
    await expectRefusedPending(await approveWith(admin, approvalId, stepUp), 'REPORT_IS_TASK_EVIDENCE', admin, approvalId, world.reportId, 1);
  });

  test('E767 A1 race g: another session holds the Report row: the decide answers busy while it is still held and never waits on it (the Report lock is NOWAIT); released, a retry applies', async () => {
    const world = await deleteWorld('rootOther', 'in-progress', false);
    const approvalId = await filedDelete(world.requester, world.reportId);
    const stepUp = await decideToken(admin, approvalId);
    const holder = await session();
    try {
      expect((await holder.client.query('SELECT id FROM reports WHERE id = $1 FOR UPDATE', [world.reportId])).rowCount).toBe(1);
      const { answer, waited } = await decideBeside(holder, () => approveWith(admin, approvalId, stepUp));
      expect(waited).toEqual([]);
      // Answered while the holder still holds the row: the retryable busy, pending, the step-up unspent, the Report live.
      await expectRefusedPending(answer, 'TASK_REVIEW_EVIDENCE_BUSY', admin, approvalId, world.reportId, 0);
    } finally { await holder.finish(); }
    expect(answered(await approveWith(admin, approvalId, stepUp))).toEqual({ status: 200, code: undefined });
    expect(await reportStateOf(world.reportId)).toBe('soft-deleted');
  });

  test('E767 A1 race c: a link to a second Task commits between the read and the Report lock: the re-read sees it and the apply refuses on that Task', async () => {
    const world = await deleteWorld('rootOther', 'in-progress', false);
    const second = await makeTask('review');
    const approvalId = await filedDelete(world.requester, world.reportId);
    const original = TaskReportLinkServiceProto().liveLinkedTaskIds;
    const reads = jest.spyOn(taskReportLinkService as any, 'liveLinkedTaskIds');
    let linkedSecond: Promise<A1Answer> | null = null;
    reads.mockImplementationOnce(async function (this: any, ...args: any[]) {
      const first = await original.apply(taskReportLinkService, args);
      // The link door locks `second` and writes the Report; the decide holds neither yet.
      linkedSecond = link(owner, second, world.reportId);
      if ((await linkedSecond).status !== 201) throw new Error('the link to the second Task did not land');
      return first;
    });
    try {
      const decided = approveWith(admin, approvalId, await decideToken(admin, approvalId));
      const answer = await Promise.race([decided,
        new Promise<A1Answer>((resolve) => setTimeout(() => resolve({ status: 0, json: { code: 'HUNG' }, text: '' }), 15000))]);
      if (answer.status === 0) {
        // A hung decide waits on the link it is itself waiting for: cancel the statement waiting on a lock, so the run
        // ends with the assertion below rather than with a stuck request at the suite's end.
        await pool.query(`SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE datname = current_database()
          AND pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND cardinality(pg_blocking_pids(pid)) > 0`);
        await decided.catch(() => undefined);
      }
      await expectRefusedPending(answer, 'REPORT_IS_TASK_EVIDENCE', admin, approvalId, world.reportId, 0);
    } finally { reads.mockRestore(); }
    expect(linkedSecond).not.toBeNull();
    expect(await liveRows(second, world.reportId)).toHaveLength(1);
    await expectInvariants();
  });

  test('E767 A1 race e: a direct delete and an approval of the same Report at once: exactly one deletes; the other answers 404, EDIT_STALE, or busy then EDIT_STALE', async () => {
    const seen: string[] = [];
    for (let round = 0; round < 6; round += 1) {
      const world = await deleteWorld('rootOther', 'in-progress', false);
      const approvalId = await filedDelete(world.requester, world.reportId);
      const stepUp = await decideToken(admin, approvalId);
      const [viaApproval, direct] = await Promise.all([approveWith(admin, approvalId, stepUp), del(world.reportId)]);
      let approvalView = viaApproval.status === 200 ? 'deleted' : `${viaApproval.status} ${viaApproval.json?.code}`;
      if (approvalView === '409 TASK_REVIEW_EVIDENCE_BUSY') {
        const retry = await approveWith(admin, approvalId, stepUp);
        approvalView = `busy then ${retry.status} ${retry.json?.code}`;
      }
      const directView = direct.status === 200 ? 'deleted' : `${direct.status}`;
      seen.push(`${approvalView} | ${directView}`);
      expect(await reportStateOf(world.reportId)).toBe('soft-deleted');
    }
    const allowed = /^(deleted \| 404|409 EDIT_STALE \| deleted|busy then 409 EDIT_STALE \| deleted)$/;
    expect(seen.filter((line) => !allowed.test(line))).toEqual([]);
  });

  test('E767 A1 race f: link, unlink, direct delete and approval in many rounds on two Reports sharing two Tasks: no 5xx, no deadlock', async () => {
    const seen: Record<string, number> = {};
    const note = (label: string, answer: { status: number; json: any }) => {
      const key = `${label} ${answer.status}${answer.json?.code ? ' ' + answer.json.code : ''}`;
      seen[key] = (seen[key] ?? 0) + 1;
      return answer.status;
    };
    for (let round = 0; round < 10; round += 1) {
      const a = await makeTask('in-progress'); const b = await makeTask('in-progress');
      const requester = await human();
      const one = await report({ author: requester.id }); const two = await report({ author: requester.id }); const fresh = await report();
      await seedLink(a, one, { minutesAgo: 30 }); await seedLink(b, one, { minutesAgo: 20 });
      await seedLink(b, two, { minutesAgo: 30 }); await seedLink(a, two, { minutesAgo: 20 });
      const approvalOne = await filedDelete(requester, one); const approvalTwo = await filedDelete(requester, two);
      const [tokenOne, tokenTwo] = [await decideToken(admin, approvalOne), await decideToken(admin, approvalTwo)];
      const statuses = await Promise.all([
        approveWith(admin, approvalOne, tokenOne).then((r) => note('approve', r)),
        approveWith(admin, approvalTwo, tokenTwo).then((r) => note('approve', r)),
        del(two).then((r) => note('delete', r)),
        link(owner, a, fresh).then((r) => note('link', r)),
        link(owner, b, one).then((r) => note('link-same', r)),
        unlink(owner, a, two).then((r) => note('unlink', r)),
      ]);
      expect([round, statuses.filter((status) => status >= 500)]).toEqual([round, []]);
    }
    const allowed = /^(approve (200|409 (REPORT_IS_TASK_EVIDENCE|TASK_REVIEW_EVIDENCE_BUSY|EDIT_STALE))|delete (200|404|409 REPORT_IS_TASK_EVIDENCE|409 TASK_REVIEW_EVIDENCE_BUSY)|link 20[01]|link-same (20[01]|404 REPORT_NOT_FOUND)|unlink (200|404 (REPORT_NOT_FOUND|TASK_REPORT_LINK_NOT_FOUND)))$/;
    expect(Object.keys(seen).filter((key) => !allowed.test(key))).toEqual([]);
    await expectInvariants();
  });
});

function TaskReportLinkServiceProto(): any { return Object.getPrototypeOf(taskReportLinkService); }

describe('E767 A1 feed lock last with the Report linked to the related Task: the decide\'s NOWAIT answers busy and the writer lapses the request', () => {
  const CASES: Array<[string, TerminalWriter, boolean]> = ([
    ['delete', 'delete', true], ['verdict', 'verdict', true], ['archive', 'archive', true],
  ] as Array<[string, TerminalWriter, boolean]>).map(([name, writer, linked]) => [`${name} (Report linked to the related Task: ${linked})`, writer, linked]);
  test.each(CASES)('E767 A1 5d report.delete decide vs %s: no 40P01, both finish, deterministic', async (_name, writer, linked) => {
    await feedLockLastCase(writer, linked);
  });
});
