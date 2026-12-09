/**
 * bulkChangeRequestsLive.test.ts — E1083 Bulk / Mass Change Requests (v1.3)
 * Slice 1 live PostgreSQL 16 + production Express router integration suite.
 *
 * Explicitly proves every binding condition of owner ruling E1083:
 *   1. Real authorization read-condition redaction with negative control;
 *      redacted `phaseId` is OMITTED (never `null`) across `bulkSelector`,
 *      `bulkSummary`, and `/bulk-items`, while stored inbox `phaseId: null`
 *      remains `null`.
 *   2. Per-Account concurrency limit of 2 (`approval_bulk_runs`), serialized
 *      per `requester_account_id`, refusing a 3rd `'running'` run while
 *      `'queued'` does not count and a separate Account is not blocked.
 *   3. Overlap detection keyed on `(requester_account_id, target_type)` with
 *      negative controls (same-account cross-connector blocked; different
 *      targetType and cross-account same-objects permitted).
 *   4. Stored-session enforcement (`dashboard_jwt` refused `403
 *      DECIDER_SESSION_KIND`, `'session'` and `'cli_session'` permitted)
 *      across ALL FOUR targets (`task.roles`, `task.access`, `phase.access`,
 *      `task.account_owner`) for BOTH `approve` AND `deny`, including the
 *      under-100 sync path.
 *   5. `approval_bulk_items` immutability triggers, `FOR UPDATE` parent lock in
 *      `enforce_approval_bulk_item_insert_delete()` (proven via PG16 lock
 *      timeout `55P03`), terminal cancel triggers, and `(C3)` snapshot tamper
 *      detection (`409 BULK_SNAPSHOT_INTEGRITY_FAILED`).
 *   6. Scoped `bulkRunId` arm in `assertDecisionEvidence` (negative + positive
 *      cases), sync <=100 and async >100 (105-item `task.roles` and Group-owned
 *      `task.account_owner`) worker execution, `(C1)` `skipped_drifted`
 *      (`TARGET_CHANGED`), and `(C2)` mid-run halts (`DECIDER_SESSION_ENDED`,
 *      `DECIDER_STANDING_LOWERED`).
 *
 * DESTRUCTIVE: writes principals, credentials, sessions, projects, phases,
 * tasks, approvals, bulk items/runs, step-up tokens, and audit rows.
 * Refuses any deployment DB; FAILS — never skips — without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: bulkChangeRequestsLive tests against real PostgreSQL and never skips.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('bulkChangeRequestsLive refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  RELAYHALL_BULK_CHANGE_REQUESTS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});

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
const { bulkChangeApplyWorker } = require('../services/BulkChangeApplyWorker');
const { bulkChangeRequestService } = require('../services/BulkChangeRequestService');
const { assertDecisionEvidence, DecisionEvidenceError } = require('../utils/decisionEvidence');
const { canonicalSha256 } = require('../utils/jcs');
const { insertGroupRow } = require('./support/groupRows');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(300_000);

const REASON = 'Bulk change request drill: synchronizing ownership and roles cleanly across items.';
const tag = (): string => crypto.randomBytes(5).toString('hex');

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

interface Caller {
  label: string;
  principalId: string;
  handle: string;
  role: string;
  sessionId?: string;
  headers: Record<string, string>;
}
interface Bearer extends Caller {
  credentialId: string;
  accountId: string;
}
interface Answer {
  status: number;
  json: any;
  text: string;
  headers: Headers;
}

async function mcpCall(who: Bearer, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: who.headers.Authorization,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text, headers: response.headers };
}

async function call(
  who: Pick<Caller, 'headers'>,
  method: string,
  routePath: string,
  body?: unknown,
  extra: Record<string, string> = {},
): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...who.headers,
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text, headers: response.headers };
}

async function makeAccount(role: string, label: string): Promise<{ id: string; handle: string }> {
  const handle = `bulk-${label}-${tag()}`;
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id::text AS id`,
    [handle, role],
  );
  return { id: String(result.rows[0].id), handle };
}

async function person(label: string, role: string): Promise<Caller> {
  const { id, handle } = await makeAccount(role, label);
  const minted = await loginSessionService.mint({ principalId: id });
  return {
    label,
    principalId: id,
    handle,
    role,
    sessionId: minted.sessionId,
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` },
  };
}

function breakGlassOf(who: Caller): Caller {
  const token = jwt.sign(
    { v: 2, sub: who.principalId, handle: who.handle, kind: 'human' },
    process.env.JWT_SECRET!,
  );
  return {
    label: `${who.label}-jwt`,
    principalId: who.principalId,
    handle: who.handle,
    role: who.role,
    headers: { Authorization: `Bearer ${token}` },
  };
}

const CONNECTOR_SCOPES = [
  'tasks:read', 'tasks:write', 'projects:read', 'projects:write',
  'phases:read', 'phases:write', 'reports:read', 'reports:write', 'principals:read',
];

async function connectorOf(account: Caller, ownSpec: Record<string, unknown> = { scopes: 'parent', objects: 'parent' }): Promise<Bearer> {
  const handle = `bulk-conn-${tag()}`;
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'bulk drill connector', $3::jsonb) RETURNING id::text AS id`,
    [handle, account.principalId, JSON.stringify(ownSpec)],
  );
  const id = String(created.rows[0].id);
  const issued = await principalService.issueCredential({
    principalId: id,
    scopes: CONNECTOR_SCOPES,
    label: `bulk-${tag()}`,
    transport: 'any',
  });
  return {
    label: `${account.label}-conn`,
    principalId: id,
    handle,
    role: 'service',
    accountId: account.principalId,
    credentialId: String(issued.credentialId),
    headers: { Authorization: `Bearer ${issued.fullKey}` },
  };
}

/** Mint a live single-use exchanged `cli_session` (`rhca_...`) bound to POST /approvals/:id/:decision. */
async function cliActSession(
  requester: Bearer,
  approver: Caller,
  approvalId: string,
  decision: 'approve' | 'deny',
  bodyWithoutStepUp: Record<string, unknown>,
): Promise<{ caller: Caller; handoffId: string }> {
  if (!approver.sessionId) {
    throw new Error('cliActSession requires approver with stored login sessionId');
  }
  const route = `/approvals/${approvalId}/${decision}`;
  const actToken = `rhca_${crypto.randomBytes(32).toString('base64url')}`;
  const actTokenHash = crypto.createHash('sha256').update(actToken).digest('hex');
  const codeHash = crypto.createHash('sha256').update(crypto.randomBytes(16).toString('hex')).digest('hex');
  const pairingHash = crypto.createHash('sha256').update(crypto.randomBytes(12).toString('hex')).digest('hex');
  const challenge = crypto.createHash('sha256').update(crypto.randomBytes(32).toString('hex')).digest('base64url');
  const bodyDigest = canonicalSha256(bodyWithoutStepUp);
  const ins = await pool.query(
    `INSERT INTO cli_handoffs (
       kind, registry_act, method, route, body, body_sha256, action, target_id,
       code_challenge, pairing_phrase_sha256, requested_by_principal_id, requested_by_credential_id,
       requester_account_id, state, approver_principal_id, approver_session_id,
       code_hash, code_expires_at, act_token_hash, approved_at, exchanged_at, act_expires_at
     ) VALUES (
       'act', 'approval.decide', 'POST', $1, $2::jsonb, $3, $4, $5,
       $6, $7, $8, $9,
       $10, 'exchanged', $11, $12,
       $13, NOW() + INTERVAL '60 seconds', $14, NOW(), NOW(), NOW() + INTERVAL '120 seconds'
     ) RETURNING id::text AS id`,
    [
      route, JSON.stringify(bodyWithoutStepUp), bodyDigest, decision, approvalId,
      challenge, pairingHash, requester.principalId, requester.credentialId,
      requester.accountId, approver.principalId, approver.sessionId,
      codeHash, actTokenHash,
    ],
  );
  return {
    handoffId: String(ins.rows[0].id),
    caller: {
      label: `${approver.label}-cli`,
      principalId: approver.principalId,
      handle: approver.handle,
      role: approver.role,
      sessionId: approver.sessionId,
      headers: { Authorization: `Bearer ${actToken}` },
    },
  };
}

async function grantRead(granteeId: string, resourceType: 'task' | 'phase' | 'project', ids: string[], issuerId: string): Promise<void> {
  for (const resourceId of ids) {
    await pool.query(
      `INSERT INTO grants (
         grantee_type, grantee_id, resource_type, resource_id, verb,
         granted_by_principal_id, expires_at
       ) VALUES ('principal', $1, $2, $3::uuid, 'read', $4, NOW() + INTERVAL '1 day')
       ON CONFLICT (grantee_type, grantee_id, resource_type, resource_id, verb)
       DO UPDATE SET expires_at = EXCLUDED.expires_at`,
      [granteeId, resourceType, resourceId, issuerId],
    );
  }
}

async function project(owner: Caller, name = `Bulk Proj ${tag()}`): Promise<string> {
  const res = await call(owner, 'POST', '/projects', { name });
  expect(res.status).toBe(201);
  return String(res.json.project.id);
}

async function phase(owner: Caller, projectId: string, name = `Bulk Phase ${tag()}`): Promise<string> {
  const res = await call(owner, 'POST', '/phases', { projectId, name, goal: 'bulk test goal' });
  expect(res.status).toBe(201);
  return String(res.json.phase.id);
}

async function task(owner: Caller, projectId: string, phaseId: string | null = null, title = `Bulk Task ${tag()}`): Promise<string> {
  const res = await call(owner, 'POST', '/tasks', {
    title,
    description: 'bulk drill',
    status: 'todo',
    project: projectId,
    ...(phaseId ? { phaseId } : {}),
  });
  expect(res.status).toBe(201);
  return String(res.json.task.id);
}

async function batchTasks(projectId: string, count: number, accountOwnerId?: string): Promise<string[]> {
  const res = await pool.query(
    `INSERT INTO tasks (title, description, status, project_id, account_owner_principal_id)
     SELECT 'Batch Task ' || g || ' ' || $2, 'bulk drill batch', 'todo', $1::uuid, $4::uuid
       FROM generate_series(1, $3) AS g
     RETURNING id::text AS id`,
    [projectId, tag(), count, accountOwnerId ?? null],
  );
  return res.rows.map((r: any) => String(r.id));
}

async function ownedGroup(holder: Caller): Promise<string> {
  const groupId = await insertGroupRow(pool, { name: `bulk-grp-${tag()}` });
  await pool.query(
    `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
    [groupId, holder.principalId],
  );
  await pool.query(
    `INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, 'owner')`,
    [groupId, holder.principalId],
  );
  return groupId;
}

async function readDigest(viewer: Caller, approvalId: string): Promise<string> {
  const res = await call(viewer, 'GET', `/approvals/${approvalId}`);
  expect(res.status).toBe(200);
  const digest = res.json?.approval?.change?.bulkDecisionDigest ?? res.json?.stepUpOffer?.digest ?? res.json?.decision?.digest;
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`Expected 64-hex decisionDigest on GET /approvals/${approvalId}, got ${JSON.stringify(res.json)}`);
  }
  return digest;
}

async function fileBulkSession(who: Caller, body: Record<string, unknown>): Promise<Answer> {
  return call(who, 'POST', '/approvals/requests/bulk', { reason: REASON, ...body });
}

async function fileBulkBearer(who: Bearer, body: Record<string, unknown>): Promise<Answer> {
  return call(who, 'POST', '/delegation/access-requests/bulk', { reason: REASON, ...body });
}

async function decide(
  decider: Caller,
  approvalId: string,
  decision: 'approve' | 'deny',
  body: Record<string, unknown> = {},
): Promise<Answer & { tokenId: string }> {
  const stepUp = await stepUpService.mint(decider.principalId, 'approval.decide', approvalId, 'password');
  const answer = await call(decider, 'POST', `/approvals/${approvalId}/${decision}`, {
    stepUpToken: stepUp.token,
    ...body,
  });
  return { ...answer, tokenId: stepUp.tokenId };
}

async function approvalRow(id: string): Promise<any> {
  return (await pool.query('SELECT * FROM approvals WHERE id = $1', [id])).rows[0];
}

async function tokenConsumed(tokenId: string): Promise<boolean> {
  return (await pool.query('SELECT consumed_at FROM step_up_tokens WHERE id = $1', [tokenId])).rows[0]?.consumed_at != null;
}

let ROOT: Caller;
let ADMIN: Caller;
let OWNER: Caller;
let USER_B: Caller;
let USER_C: Caller;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = buildApp().listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      origin = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
  ROOT = await person('root', 'admin');
  ADMIN = await person('admin', 'operator');
  OWNER = await person('owner', 'user');
  USER_B = await person('userb', 'user');
  USER_C = await person('userc', 'user');
  await pool.query(
    `UPDATE approval_bulk_runs SET status = 'failed', finished_at = NOW(), last_error = 'STALE_TEST_CLEANUP'
      WHERE status IN ('queued', 'running')`,
  );
});

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

// ═════════════════════════════ TESTS ═════════════════════════════

describe('E1083 Bulk Change Requests (v1.3 Slice 1)', () => {
  it('B0: feature flag off/unset fails closed (404 BULK_CHANGE_REQUESTS_DISABLED) across all 6 REST routes & MCP while single-object works', async () => {
    const conn = await connectorOf(OWNER);
    const p1 = await project(OWNER);
    const t1 = await task(OWNER, p1);
    const seededBulk = await fileBulkBearer(conn, {
      targetType: 'task.roles', targetIds: [t1], change: { shepherdPrincipalId: USER_B.principalId },
    });
    expect(seededBulk.status).toBe(202);
    const seededId = String(seededBulk.json.approval.id);

    const prevFlag = process.env.RELAYHALL_BULK_CHANGE_REQUESTS;
    delete process.env.RELAYHALL_BULK_CHANGE_REQUESTS;
    try {
      const sPrev = await call(OWNER, 'POST', '/approvals/requests/preview-bulk', {
        targetType: 'task.roles', targetIds: [t1], change: { shepherdPrincipalId: USER_B.principalId },
      });
      const sFile = await fileBulkSession(OWNER, {
        targetType: 'task.roles', targetIds: [t1], change: { shepherdPrincipalId: USER_B.principalId },
      });
      const sItems = await call(OWNER, 'GET', `/approvals/${seededId}/bulk-items`);
      const bPrev = await call(conn, 'POST', '/delegation/access-requests/preview-bulk', {
        targetType: 'task.roles', targetIds: [t1], change: { shepherdPrincipalId: USER_B.principalId },
      });
      const bFile = await fileBulkBearer(conn, {
        targetType: 'task.roles', targetIds: [t1], change: { shepherdPrincipalId: USER_B.principalId },
      });
      const bItems = await call(conn, 'GET', `/delegation/access-requests/${seededId}/bulk-items`);
      expect([sPrev.status, sPrev.json?.code]).toEqual([404, 'BULK_CHANGE_REQUESTS_DISABLED']);
      expect([sFile.status, sFile.json?.code]).toEqual([404, 'BULK_CHANGE_REQUESTS_DISABLED']);
      expect([sItems.status, sItems.json?.code]).toEqual([404, 'BULK_CHANGE_REQUESTS_DISABLED']);
      expect([bPrev.status, bPrev.json?.code]).toEqual([404, 'BULK_CHANGE_REQUESTS_DISABLED']);
      expect([bFile.status, bFile.json?.code]).toEqual([404, 'BULK_CHANGE_REQUESTS_DISABLED']);
      expect([bItems.status, bItems.json?.code]).toEqual([404, 'BULK_CHANGE_REQUESTS_DISABLED']);

      // MCP bulk actions also fail closed when flag is unset/off
      await mcpCall(conn, 'relayhall_brief_compile', { session: true });
      for (const bulkCall of [
        { action: 'preview_bulk', targetType: 'task.roles', targetIds: [t1], change: { verifierPrincipalId: USER_B.principalId } },
        { action: 'file_bulk', targetType: 'task.roles', targetIds: [t1], change: { verifierPrincipalId: USER_B.principalId }, reason: REASON },
        { action: 'bulk_items', approvalId: seededId },
      ]) {
        const res = await mcpCall(conn, 'relayhall_access_request', bulkCall);
        expect(res.status).toBe(200);
        expect(res.json?.result?.isError).toBe(true);
        expect(String(res.json?.result?.content?.[0]?.text ?? '')).toContain('BULK_CHANGE_REQUESTS_DISABLED');
      }

      // Single-object relayhall_access_request preview & status keep working when bulk is OFF
      const singlePrev = await mcpCall(conn, 'relayhall_access_request', {
        action: 'preview', objectType: 'task', targetId: t1,
      });
      expect(singlePrev.status).toBe(200);
      expect(singlePrev.json?.result?.isError).toBeFalsy();
    } finally {
      process.env.RELAYHALL_BULK_CHANGE_REQUESTS = prevFlag;
      await call(OWNER, 'POST', `/approvals/${seededId}/withdraw`).catch(() => undefined);
    }
  });

  it('B1: preview writes zero DB rows and enforces bounds, G(Task), completed exclusion, and report.visibility block', async () => {
    const conn = await connectorOf(OWNER);
    const p1 = await project(OWNER);
    const tTodo = await task(OWNER, p1);
    const tDone = await task(OWNER, p1);
    await pool.query(`UPDATE tasks SET status = 'completed' WHERE id = $1`, [tDone]);
    const tExtra1 = await task(OWNER, p1);
    await task(OWNER, p1);
    const restrRes = await call(OWNER, 'PATCH', `/tasks/${tExtra1}/access`, { restricted: true, reason: REASON });
    expect(restrRes.status).toBe(200);

    const approvalsBefore = Number((await pool.query('SELECT COUNT(*)::int AS n FROM approvals')).rows[0].n);
    const auditsBefore = Number((await pool.query('SELECT COUNT(*)::int AS n FROM audit_events')).rows[0].n);

    // Dry-run predicate preview on task.roles (excludes completed automatically when statuses omitted)
    const prev = await call(conn, 'POST', '/delegation/access-requests/preview-bulk', {
      targetType: 'task.roles',
      selector: { scopeType: 'task', projectId: p1 },
      change: { shepherdPrincipalId: USER_B.principalId },
    });
    expect(prev.status).toBe(200);
    expect(prev.json.eligible).toBe(true);
    expect(prev.json.matchedCount).toBe(3); // tTodo, tExtra1, tExtra2 (tDone excluded)
    expect(prev.json.actionableCount).toBe(3);
    expect(prev.json.previewHash).toMatch(/^[0-9a-f]{64}$/);
    expect(prev.json.beforeHistogram).toBeTruthy();

    // Zero side-effects check
    expect(Number((await pool.query('SELECT COUNT(*)::int AS n FROM approvals')).rows[0].n)).toBe(approvalsBefore);
    expect(Number((await pool.query('SELECT COUNT(*)::int AS n FROM audit_events')).rows[0].n)).toBe(auditsBefore);

    // report.visibility refused
    const repRef = await call(OWNER, 'POST', '/approvals/requests/preview-bulk', {
      targetType: 'report.visibility', targetIds: [tTodo], change: { visibility: 'public' },
    });
    expect([repRef.status, repRef.json?.code]).toEqual([422, 'TARGET_NOT_REQUESTABLE']);

    // completed status refused on task.roles
    const compRef = await call(OWNER, 'POST', '/approvals/requests/preview-bulk', {
      targetType: 'task.roles',
      selector: { scopeType: 'task', projectId: p1, statuses: ['completed'] },
      change: { shepherdPrincipalId: USER_B.principalId },
    });
    expect([compRef.status, compRef.json?.code]).toEqual([422, 'BULK_STATUS_INELIGIBLE']);

    // empty selector refused
    const emptySel = await call(ADMIN, 'POST', '/approvals/requests/preview-bulk', {
      targetType: 'task.access',
      selector: { scopeType: 'task', crossProject: true },
      change: { restricted: true },
    });
    expect([emptySel.status, emptySel.json?.code]).toEqual([422, 'BULK_SELECTOR_TOO_BROAD']);

    // G(Task) conflict: assignee USER_B named as verifier
    const tGuard = await task(OWNER, p1);
    await pool.query(`UPDATE tasks SET owner_principal_id = $2 WHERE id = $1`, [tGuard, USER_B.principalId]);
    const gConflict = await call(OWNER, 'POST', '/approvals/requests/preview-bulk', {
      targetType: 'task.roles',
      targetIds: [tGuard],
      onIneligible: 'reject',
      change: { verifierPrincipalId: USER_B.principalId },
    });
    expect([gConflict.status, gConflict.json?.code]).toEqual([409, 'CLAIMANT_VERIFIER_CONFLICT']);
    const gConflictSkip = await call(OWNER, 'POST', '/approvals/requests/preview-bulk', {
      targetType: 'task.roles',
      targetIds: [tGuard],
      onIneligible: 'skip',
      change: { verifierPrincipalId: USER_B.principalId },
    });
    expect(gConflictSkip.status).toBe(200);
    expect(gConflictSkip.json.eligible).toBe(false);
    expect(gConflictSkip.json.skippedCounts.ineligible).toBe(1);
    expect(gConflictSkip.json.verifierFlags.assigneeAsVerifierCount).toBe(1);

    // Explicit > 500 UUIDs refused
    const ids501 = Array.from({ length: 501 }, () => crypto.randomUUID());
    const tooManyExplicit = await call(ADMIN, 'POST', '/approvals/requests/preview-bulk', {
      targetType: 'task.access', targetIds: ids501, change: { restricted: true },
    });
    expect([tooManyExplicit.status, tooManyExplicit.json?.code]).toEqual([422, 'BULK_EXPLICIT_LIMIT_EXCEEDED']);

    // Matched-objects ceiling via env override
    const prevMax = process.env.RELAYHALL_BULK_MAX_OBJECTS;
    process.env.RELAYHALL_BULK_MAX_OBJECTS = '2';
    try {
      const overCapPrev = await call(OWNER, 'POST', '/approvals/requests/preview-bulk', {
        targetType: 'task.access',
        selector: { scopeType: 'task', projectId: p1 },
        change: { restricted: false },
      });
      expect(overCapPrev.status).toBe(200);
      expect(overCapPrev.json.eligible).toBe(false);
      expect(overCapPrev.json.exceedsLimit).toBe(true);
      expect(overCapPrev.json.matchedCount).toBe(5);

      const overCapFile = await fileBulkSession(OWNER, {
        targetType: 'task.access',
        selector: { scopeType: 'task', projectId: p1 },
        change: { restricted: false },
      });
      expect([overCapFile.status, overCapFile.json?.code]).toEqual([422, 'BULK_TARGET_LIMIT_EXCEEDED']);
    } finally {
      if (prevMax === undefined) delete process.env.RELAYHALL_BULK_MAX_OBJECTS;
      else process.env.RELAYHALL_BULK_MAX_OBJECTS = prevMax;
    }

    // onIneligible: 'reject' vs 'skip' on mixed explicit batch ([tTodo, tGuard] where tGuard triggers G(Task) conflict)
    const rejInel = await fileBulkSession(OWNER, {
      targetType: 'task.roles',
      targetIds: [tTodo, tGuard],
      onIneligible: 'reject',
      change: { verifierPrincipalId: USER_B.principalId },
    });
    expect([rejInel.status, rejInel.json?.code]).toEqual([409, 'CLAIMANT_VERIFIER_CONFLICT']);

    const skipInel = await fileBulkSession(OWNER, {
      targetType: 'task.roles',
      targetIds: [tTodo, tGuard],
      onIneligible: 'skip',
      change: { verifierPrincipalId: USER_B.principalId },
    });
    expect(skipInel.status).toBe(202);
    expect(skipInel.json.approval.bulkSummary.actionableCount).toBe(1);
    expect(skipInel.json.approval.bulkSummary.skippedCounts.ineligible).toBe(1);

    // Clean withdraw so pending doesn't pollute overlap checks later
    const wd = await call(OWNER, 'POST', `/approvals/${skipInel.json.approval.id}/withdraw`);
    expect(wd.status).toBe(200);

    // Also verify already_at_target skips peacefully (tExtra1 already restricted=true)
    const skipAlready = await fileBulkSession(OWNER, {
      targetType: 'task.access',
      targetIds: [tTodo, tExtra1],
      onIneligible: 'reject',
      change: { restricted: true },
    });
    expect(skipAlready.status).toBe(202);
    expect(skipAlready.json.approval.bulkSummary.actionableCount).toBe(1);
    expect(skipAlready.json.approval.bulkSummary.skippedCounts.alreadyAtTarget).toBe(1);
    await call(OWNER, 'POST', `/approvals/${skipAlready.json.approval.id}/withdraw`);
  });

  it('B2 (E1083 Condition #1): real authorization redaction with negative control; redacted phaseId is OMITTED, never null', async () => {
    const filer = await person('red-filer', 'user');
    const filerConn = await connectorOf(filer, { scopes: 'parent', objects: 'parent' });
    const pOwnedA = await project(filer, `Red Owned A ${tag()}`);
    const pOwnedB = await project(filer, `Red Owned B ${tag()}`);
    const phOpen = await phase(filer, pOwnedA, 'Open Phase');
    const phHidden = await phase(filer, pOwnedA, 'Hidden Phase');
    const taskInOpenPh = await task(filer, pOwnedA, phOpen, 'Task Open Ph');
    const taskInHiddenPh = await task(filer, pOwnedA, phHidden, 'Task Hidden Ph');
    const taskInbox = await task(filer, pOwnedA, null, 'Task Inbox');
    const taskInHiddenProj = await task(filer, pOwnedB, null, 'Task Hidden Proj');

    // File Bulk #A: predicate selector targeting phHidden (will become unreadable phaseId!)
    const fileA = await fileBulkBearer(filerConn, {
      targetType: 'task.roles',
      selector: { scopeType: 'task', projectId: pOwnedA, phaseId: phHidden },
      change: { shepherdPrincipalId: USER_B.principalId },
    });
    expect(fileA.status).toBe(202);
    const idA = String(fileA.json.approval.id);

    // File Bulk #B: predicate selector explicitly targeting inbox (`phaseId: null`)
    const fileB = await fileBulkBearer(filerConn, {
      targetType: 'task.roles',
      selector: { scopeType: 'task', projectId: pOwnedA, phaseId: null },
      change: { shepherdPrincipalId: USER_C.principalId },
    });
    expect(fileB.status).toBe(202);
    const idB = String(fileB.json.approval.id);

    // File Bulk #C: explicit selector across all 4 tasks (open phase, hidden phase, inbox, hidden project)
    const fileC = await fileBulkBearer(filerConn, {
      targetType: 'task.access',
      targetIds: [taskInOpenPh, taskInHiddenPh, taskInbox, taskInHiddenProj],
      change: { restricted: true },
    });
    expect(fileC.status).toBe(202);
    const idC = String(fileC.json.approval.id);

    // Now revoke `filer`'s broad ownership via real DB/route state: restrict phHidden via attributed route as filer,
    // transfer pOwnedA & pOwnedB to OWNER, and grant `filer` ONLY exact read on [phOpen, taskInOpenPh, taskInHiddenPh, taskInbox].
    const phRev = (await pool.query(`SELECT revision FROM phases WHERE id = $1`, [phHidden])).rows[0]?.revision;
    const phRestr = await call(filer, 'PATCH', `/phases/${phHidden}/access`, {
      revision: phRev, restricted: true, reason: REASON,
    });
    expect(phRestr.status).toBe(200);
    await pool.query(`UPDATE projects SET owner_principal_id = $1, visibility = 'private' WHERE id IN ($2, $3)`,
      [OWNER.principalId, pOwnedA, pOwnedB]);
    await pool.query(
      `UPDATE tasks SET shepherd_principal_id = $1, creator_principal_id = NULL, owner_principal_id = NULL, account_owner_principal_id = NULL WHERE id = $2`,
      [OWNER.principalId, taskInHiddenProj],
    );
    await pool.query(`DELETE FROM grants WHERE grantee_type = 'principal' AND grantee_id = $1`, [filer.principalId]);
    await grantRead(filer.principalId, 'project', [pOwnedA], OWNER.principalId);
    await grantRead(filer.principalId, 'phase', [phOpen], OWNER.principalId);
    await grantRead(filer.principalId, 'task', [taskInOpenPh, taskInHiddenPh, taskInbox], OWNER.principalId);
    // Also mirror read grants onto filerConn's service principal or keep own_expression objects='parent' (already set!)

    // Negative control: FULL_VIEWER (ADMIN) reads exact unredacted data across all endpoints
    const adminA = await call(ADMIN, 'GET', `/approvals/${idA}`);
    expect(adminA.status).toBe(200);
    expect(adminA.json.approval.change.bulkSelector.phaseId).toBe(phHidden);

    const adminCItems = await call(ADMIN, 'GET', `/approvals/${idC}/bulk-items`);
    expect(adminCItems.status).toBe(200);
    expect(adminCItems.json.totalSnapshotCount).toBe(4);
    expect(adminCItems.json.visibleMatchingCount).toBe(4);
    expect(adminCItems.json.omittedUnreadableCount).toBe(0);
    const adminHiddenPhItem = adminCItems.json.items.find((i: any) => i.objectId === taskInHiddenPh);
    expect(adminHiddenPhItem.phaseId).toBe(phHidden);

    // Positive redaction check for LIMITED_VIEWER (`filer` & `filerConn`) across ALL read surfaces:
    // 1. GET /approvals/:id (session requester)
    const limA = await call(filer, 'GET', `/approvals/${idA}`);
    expect(limA.status).toBe(200);
    const selA = limA.json.approval.change.bulkSelector;
    expect(Object.prototype.hasOwnProperty.call(selA, 'phaseId')).toBe(false);
    expect(selA.phaseId).toBeUndefined();
    expect(selA.omittedUnreadableSelectorCount).toBeGreaterThanOrEqual(1);

    // Inbox selector MUST preserve phaseId: null (distinguishing redacted vs unphased!)
    const limB = await call(filer, 'GET', `/approvals/${idB}`);
    expect(limB.status).toBe(200);
    const selB = limB.json.approval.change.bulkSelector;
    expect(Object.prototype.hasOwnProperty.call(selB, 'phaseId')).toBe(true);
    expect(selB.phaseId).toBeNull();

    // 2. GET /approvals (list) & GET /approvals?view=hub & GET /delegation/access-requests/:id
    const limList = await call(filer, 'GET', '/approvals?kind=change');
    expect(limList.status).toBe(200);
    const listedA = limList.json.approvals.find((a: any) => String(a.id) === idA);
    expect(Object.prototype.hasOwnProperty.call(listedA.change.bulkSelector, 'phaseId')).toBe(false);

    const limHub = await call(filer, 'GET', '/approvals?view=hub&kind=change&status=pending');
    expect(limHub.status).toBe(200);
    const hubA = limHub.json.approvals.find((a: any) => String(a.id) === idA);
    expect(Object.prototype.hasOwnProperty.call(hubA.change.bulkSelector, 'phaseId')).toBe(false);

    const connA = await call(filerConn, 'GET', `/delegation/access-requests/${idA}`);
    expect(connA.status).toBe(200);
    expect(Object.prototype.hasOwnProperty.call(connA.json.approval.bulkSelector, 'phaseId')).toBe(false);

    // 3. Summary sampleItems & /bulk-items (JSON & CSV) on Bulk #C
    const limC = await call(filer, 'GET', `/approvals/${idC}`);
    expect(limC.status).toBe(200);
    const sumC = limC.json.approval.change.bulkSummary;
    expect(sumC.omittedUnreadableCount).toBeGreaterThanOrEqual(1);
    const sumHiddenPhSample = sumC.sampleItems.find((s: any) => s.objectId === taskInHiddenPh);
    if (sumHiddenPhSample) {
      expect(Object.prototype.hasOwnProperty.call(sumHiddenPhSample, 'phaseId')).toBe(false);
    }
    expect(sumC.sampleItems.find((s: any) => s.objectId === taskInHiddenProj)).toBeUndefined();

    for (const url of [`/approvals/${idC}/bulk-items`, `/delegation/access-requests/${idC}/bulk-items`]) {
      const caller = url.startsWith('/delegation') ? filerConn : filer;
      const itemsRes = await call(caller, 'GET', url);
      expect(itemsRes.status).toBe(200);
      expect(itemsRes.json.totalSnapshotCount).toBe(4);
      expect(itemsRes.json.visibleMatchingCount).toBe(3);
      expect(itemsRes.json.omittedUnreadableCount).toBe(1);
      const ids = itemsRes.json.items.map((it: any) => it.objectId);
      expect(ids).toContain(taskInOpenPh);
      expect(ids).toContain(taskInHiddenPh);
      expect(ids).toContain(taskInbox);
      expect(ids).not.toContain(taskInHiddenProj);

      const openIt = itemsRes.json.items.find((it: any) => it.objectId === taskInOpenPh);
      const hiddenPhIt = itemsRes.json.items.find((it: any) => it.objectId === taskInHiddenPh);
      const inboxIt = itemsRes.json.items.find((it: any) => it.objectId === taskInbox);
      expect(openIt.phaseId).toBe(phOpen);
      expect(Object.prototype.hasOwnProperty.call(hiddenPhIt, 'phaseId')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(inboxIt, 'phaseId')).toBe(true);
      expect(inboxIt.phaseId).toBeNull();

      const csvRes = await call(caller, 'GET', `${url}?format=csv`);
      expect(csvRes.status).toBe(200);
      expect(csvRes.headers.get('x-relayhall-omitted-unreadable-count')).toBe('1');
      expect(csvRes.text).not.toContain(taskInHiddenProj);
    }

    // Withdraw all 3 so pending rows don't interfere with later suites
    for (const id of [idA, idB, idC]) {
      await call(filer, 'POST', `/approvals/${id}/withdraw`);
    }
  });

  it('B3 (E1083 Condition #3): overlap keyed on (requester_account_id, target_type) with negative cases', async () => {
    const acctA = await person('ovl-a', 'user');
    const acctB = await person('ovl-b', 'user');
    const connA1 = await connectorOf(acctA);
    const connA2 = await connectorOf(acctA);
    const pA = await project(acctA);
    const t1 = await task(acctA, pA);
    const t2 = await task(acctA, pA);
    const t3 = await task(acctA, pA);
    // Grant acctB owner/steward standing on pA via Group ownership so acctB can file on [t1, t2] cleanly
    const sharedGrp = await ownedGroup(acctB);
    await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local') ON CONFLICT DO NOTHING`, [sharedGrp, acctA.principalId]);
    await pool.query(`INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING`, [sharedGrp, acctA.principalId]);
    await pool.query(`UPDATE projects SET owner_principal_id = $1 WHERE id = $2`, [sharedGrp, pA]);

    // 1. Single-object request under acctA via connA1 on t1
    const single1 = await call(connA1, 'POST', '/delegation/access-requests', {
      kind: 'change', targetType: 'task.roles', targetId: t1,
      change: { shepherdPrincipalId: USER_B.principalId }, reason: REASON,
    });
    expect(single1.status).toBe(202);

    // 2. Bulk overlapping [t1, t2] by connA2 (same Account acctA, different connector) -> 409 BULK_OVERLAP_PENDING
    const bulkOverlapSingle = await fileBulkBearer(connA2, {
      targetType: 'task.roles', targetIds: [t1, t2],
      change: { shepherdPrincipalId: USER_C.principalId },
    });
    expect([bulkOverlapSingle.status, bulkOverlapSingle.json?.code]).toEqual([409, 'BULK_OVERLAP_PENDING']);

    // 3. Bulk under acctA on [t2, t3] via connA1 succeeds
    const bulk23 = await fileBulkBearer(connA1, {
      targetType: 'task.roles', targetIds: [t2, t3],
      change: { shepherdPrincipalId: USER_B.principalId },
    });
    expect(bulk23.status).toBe(202);

    // 4. Exact duplicate bulk [t2, t3] under acctA via connA2 -> 409 CHANGE_PENDING
    const exactDup = await fileBulkBearer(connA2, {
      targetType: 'task.roles', targetIds: [t2, t3],
      change: { shepherdPrincipalId: USER_B.principalId },
    });
    expect([exactDup.status, exactDup.json?.code]).toEqual([409, 'CHANGE_PENDING']);

    // 5. Partial bulk overlap [t3] or single-object on t2 under acctA -> 409
    const singleOnBulk = await call(connA2, 'POST', '/delegation/access-requests', {
      kind: 'change', targetType: 'task.roles', targetId: t2,
      change: { shepherdPrincipalId: USER_C.principalId }, reason: REASON,
    });
    expect([409]).toContain(singleOnBulk.status);
    expect(['CHANGE_PENDING', 'BULK_OVERLAP_PENDING']).toContain(singleOnBulk.json?.code);

    // Negative control A: different targetType (`task.access`) on SAME [t2, t3] under SAME acctA -> ALLOWED
    const diffTarget = await fileBulkBearer(connA2, {
      targetType: 'task.access', targetIds: [t2, t3],
      change: { restricted: true },
    });
    expect(diffTarget.status).toBe(202);

    // Negative control B: cross-account (`acctB`) filing `task.roles` on SAME [t2, t3] while `acctA` pending -> ALLOWED
    const crossAcct = await fileBulkSession(acctB, {
      targetType: 'task.roles', targetIds: [t2, t3],
      change: { shepherdPrincipalId: USER_B.principalId },
    });
    expect(crossAcct.status).toBe(202);

    // Cleanup pending items
    for (const id of [single1.json.approval.id, bulk23.json.approval.id, diffTarget.json.approval.id]) {
      await call(acctA, 'POST', `/approvals/${id}/withdraw`);
    }
    await call(acctB, 'POST', `/approvals/${crossAcct.json.approval.id}/withdraw`);
  });

  it('B4 (E1083 Condition #4): stored-session required (dashboard_jwt 403 DECIDER_SESSION_KIND, session & cli_session allowed) across ALL 4 targets for BOTH approve AND deny on under-100 path', async () => {
    const filer = await person('ss-filer', 'operator');
    const filerConn = await connectorOf(filer);
    const p1 = await project(ADMIN, `StoredSession Proj ${tag()}`);
    const phA = await phase(ADMIN, p1, 'Phase A');
    const phB = await phase(ADMIN, p1, 'Phase B');
    const phC = await phase(ADMIN, p1, 'Phase C');
    const phD = await phase(ADMIN, p1, 'Phase D');

    const rootGlass = breakGlassOf(ROOT);
    const adminGlass = breakGlassOf(ADMIN);

    type CaseSpec = {
      targetType: 'task.roles' | 'task.access' | 'phase.access' | 'task.account_owner';
      makeChange: (decisionIdx: number) => Promise<{ targetIds: string[]; change: Record<string, unknown> }>;
      decider: Caller;
      glass: Caller;
    };

    const cases: CaseSpec[] = [
      {
        targetType: 'task.roles',
        decider: ADMIN,
        glass: adminGlass,
        makeChange: async () => ({
          targetIds: [await task(ADMIN, p1, phA), await task(ADMIN, p1, phA)],
          change: { shepherdPrincipalId: USER_B.principalId },
        }),
      },
      {
        targetType: 'task.access',
        decider: ADMIN,
        glass: adminGlass,
        makeChange: async () => ({
          targetIds: [await task(ADMIN, p1, phB), await task(ADMIN, p1, phB)],
          change: { restricted: true },
        }),
      },
      {
        targetType: 'phase.access',
        decider: ADMIN,
        glass: adminGlass,
        makeChange: async (idx) => ({
          targetIds: idx === 0 ? [phA, phB] : [phC, phD],
          change: { restricted: true },
        }),
      },
      {
        targetType: 'task.account_owner',
        decider: ROOT,
        glass: rootGlass,
        makeChange: async () => ({
          targetIds: [await task(ADMIN, p1, phC), await task(ADMIN, p1, phC)],
          change: { accountOwnerPrincipalId: USER_C.principalId },
        }),
      },
    ];

    for (const c of cases) {
      // One approval per (targetType, decision='approve' | 'deny') for session, and one per (targetType, decision) for cli_session
      for (const decision of ['approve', 'deny'] as const) {
        const payloadA = await c.makeChange(decision === 'approve' ? 0 : 1);
        const f1 = await fileBulkBearer(filerConn, {
          targetType: c.targetType,
          targetIds: payloadA.targetIds,
          change: payloadA.change,
        });
        expect(f1.status).toBe(202);
        const id1 = String(f1.json.approval.id);
        const digest1 = await readDigest(c.decider, id1);

        // 1) dashboard_jwt MUST be refused 403 DECIDER_SESSION_KIND (step-up NOT spent, row still pending)
        const glassRes = await decide(
          c.glass,
          id1,
          decision,
          decision === 'approve' ? { shownDigest: digest1 } : { reason: 'denied via break glass' },
        );
        expect({ targetType: c.targetType, decision, status: glassRes.status, code: glassRes.json?.code }).toEqual({
          targetType: c.targetType, decision, status: 403, code: 'DECIDER_SESSION_KIND',
        });
        expect(await tokenConsumed(glassRes.tokenId)).toBe(false);
        expect((await approvalRow(id1)).status).toBe('pending');

        // Also test missing/wrong shownDigest on approve before succeeding
        if (decision === 'approve') {
          const badDigest = await decide(c.decider, id1, 'approve', { shownDigest: '0'.repeat(64) });
          expect([badDigest.status, badDigest.json?.code]).toEqual([409, 'APPROVAL_CHANGED_SINCE_SHOWN']);
          expect(await tokenConsumed(badDigest.tokenId)).toBe(false);
        }

        // 2) stored `'session'` MUST succeed on under-100 path
        const sessRes = await decide(
          c.decider,
          id1,
          decision,
          decision === 'approve' ? { shownDigest: digest1 } : { reason: `session deny ${c.targetType}` },
        );
        expect({ targetType: c.targetType, decision, status: sessRes.status }).toEqual({
          targetType: c.targetType, decision, status: 200,
        });
        expect(sessRes.json.approval.status).toBe(decision === 'approve' ? 'approved' : 'denied');
        if (decision === 'approve') {
          expect(sessRes.json.approval.change.appliedAt).toBeTruthy();
        } else {
          const itemRows = (await pool.query(
            `SELECT apply_status FROM approval_bulk_items WHERE approval_id = $1`, [id1],
          )).rows;
          expect(itemRows.every((r: any) => r.apply_status === 'cancelled')).toBe(true);
        }

        // 3) stored `'cli_session'` (`rhca_...`) MUST ALSO succeed on under-100 path for approve & deny
        const payloadB = c.targetType === 'phase.access'
          ? { targetIds: [await phase(ADMIN, p1), await phase(ADMIN, p1)], change: { restricted: true } }
          : await c.makeChange(2);
        const f2 = await fileBulkBearer(filerConn, {
          targetType: c.targetType,
          targetIds: payloadB.targetIds,
          change: payloadB.change,
        });
        expect(f2.status).toBe(202);
        const id2 = String(f2.json.approval.id);
        const digest2 = await readDigest(c.decider, id2);
        const bodyWithoutStepUp: Record<string, unknown> = decision === 'approve'
          ? { shownDigest: digest2 }
          : { reason: `cli_session deny ${c.targetType}` };
        const { caller: cliCaller, handoffId } = await cliActSession(filerConn, c.decider, id2, decision, bodyWithoutStepUp);
        const cliStepUp = await stepUpService.mint(c.decider.principalId, 'approval.decide', id2, 'password');
        await pool.query(`UPDATE step_up_tokens SET handoff_id = $2 WHERE id = $1`, [cliStepUp.tokenId, handoffId]);
        const cliRes = await call(cliCaller, 'POST', `/approvals/${id2}/${decision}`, {
          stepUpToken: cliStepUp.token,
          ...bodyWithoutStepUp,
        });
        expect({ targetType: c.targetType, decision, cliStatus: cliRes.status }).toEqual({
          targetType: c.targetType, decision, cliStatus: 200,
        });
        expect(cliRes.json.approval.status).toBe(decision === 'approve' ? 'approved' : 'denied');
      }
    }
  });

  it('B5 (E1083 Condition #5 & (C3)): item immutability triggers, FOR UPDATE parent lock contention (55P03), cancel trigger, and snapshot hash tamper guard', async () => {
    const p1 = await project(OWNER);
    const t1 = await task(OWNER, p1);
    const t2 = await task(OWNER, p1);

    const filed = await fileBulkSession(OWNER, {
      targetType: 'task.access', targetIds: [t1, t2], change: { restricted: true },
    });
    expect(filed.status).toBe(202);
    const appId = String(filed.json.approval.id);

    // 1. Immutability trigger: cannot mutate frozen snapshot columns while pending
    await expect(pool.query(
      `UPDATE approval_bulk_items SET filing_eligibility = 'skipped_ineligible' WHERE approval_id = $1 AND ordinal = 0`,
      [appId],
    )).rejects.toThrow(/immutable/i);

    // 2. Prove parent `approvals` row is locked FOR UPDATE inside `enforce_approval_bulk_item_insert_delete()`:
    const c1 = await pool.connect();
    const c2 = await pool.connect();
    try {
      await c1.query('BEGIN');
      await c1.query('SELECT id FROM approvals WHERE id = $1 FOR UPDATE', [appId]);

      await c2.query('BEGIN');
      await c2.query(`SET LOCAL lock_timeout = '150ms'`);
      let pgCode: string | undefined;
      try {
        await c2.query(
          `INSERT INTO approval_bulk_items (approval_id, ordinal, object_type, object_id, before_state, filing_eligibility)
           VALUES ($1, 99, 'task', $2, '{}'::jsonb, 'actionable')`,
          [appId, crypto.randomUUID()],
        );
      } catch (e: any) {
        pgCode = e?.code;
      } finally {
        await c2.query('ROLLBACK').catch(() => undefined);
      }
      expect(pgCode).toBe('55P03'); // lock_not_available -> proves parent FOR UPDATE in trigger!
      await c1.query('ROLLBACK');
    } finally {
      c1.release();
      c2.release();
    }

    // 3. (C3) Snapshot hash tampering blocked BOTH by DB immutability trigger AND service lock verification
    const digest = await readDigest(ADMIN, appId);
    const savedRow = await approvalRow(appId);
    await expect(pool.query(`UPDATE approvals SET bulk_snapshot_hash = $2 WHERE id = $1`, [appId, 'f'.repeat(64)]))
      .rejects.toThrow(/never change after filing/i);
    const cTamper = await pool.connect();
    try {
      await cTamper.query('BEGIN');
      let errCode: string | undefined;
      try {
        await bulkChangeRequestService.recomputeAndVerifySnapshotHashUnderLock(
          cTamper,
          { ...savedRow, bulk_snapshot_hash: 'f'.repeat(64) },
          { principalId: ADMIN.principalId, handle: ADMIN.handle, authMethod: 'session' },
        );
      } catch (e: any) {
        errCode = e?.code;
      } finally {
        await cTamper.query('ROLLBACK').catch(() => undefined);
      }
      expect(errCode).toBe('BULK_SNAPSHOT_INTEGRITY_FAILED');
    } finally {
      cTamper.release();
    }

    // 4. Approve via ADMIN, then prove outcome immutability AND INSERT / DELETE after decide are blocked
    const okRes = await decide(ADMIN, appId, 'approve', { shownDigest: digest });
    expect(okRes.status).toBe(200);
    await expect(pool.query(
      `UPDATE approval_bulk_items SET apply_status = 'failed' WHERE approval_id = $1 AND ordinal = 0`,
      [appId],
    )).rejects.toThrow(/terminal/i);
    await expect(pool.query(
      `INSERT INTO approval_bulk_items (approval_id, ordinal, object_type, object_id, before_state, filing_eligibility)
       VALUES ($1, 100, 'task', $2, '{}'::jsonb, 'actionable')`,
      [appId, crypto.randomUUID()],
    )).rejects.toThrow(/decided/i);
    await expect(pool.query(
      `DELETE FROM approval_bulk_items WHERE approval_id = $1 AND ordinal = 0`,
      [appId],
    )).rejects.toThrow(/decided/i);

    // 5. Withdraw / terminal cancel trigger test
    const t3 = await task(OWNER, p1);
    const fWithdraw = await fileBulkSession(OWNER, {
      targetType: 'task.roles', targetIds: [t3], change: { shepherdPrincipalId: USER_B.principalId },
    });
    expect(fWithdraw.status).toBe(202);
    const wd = await call(OWNER, 'POST', `/approvals/${fWithdraw.json.approval.id}/withdraw`);
    expect(wd.status).toBe(200);
    const wdItem = (await pool.query(
      `SELECT apply_status FROM approval_bulk_items WHERE approval_id = $1`, [fWithdraw.json.approval.id],
    )).rows[0];
    expect(wdItem.apply_status).toBe('cancelled');
  });

  it('B6 (E1083 Condition #2): per-Account run limit of 2 serialized cleanly while queued runs do not count & separate Account is unblocked', async () => {
    const acctA = await person('lim-a', 'operator');
    const acctB = await person('lim-b', 'operator');
    const pA = await project(acctA, `Lim A ${tag()}`);
    const pB = await project(acctB, `Lim B ${tag()}`);

    // Create 3 separate 101-task sets under acctA and 1 set under acctB so all 4 enqueue approval_bulk_runs (>100 items)
    const runIdsA: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const ids = await batchTasks(pA, 101, acctA.principalId);
      const f = await fileBulkSession(acctA, {
        targetType: 'task.access', targetIds: ids, change: { restricted: true },
      });
      expect(f.status).toBe(202);
      const appId = String(f.json.approval.id);
      const d = await readDigest(ADMIN, appId);
      const dec = await decide(ADMIN, appId, 'approve', { shownDigest: d });
      expect(dec.status).toBe(202);
      runIdsA.push(String(dec.json.bulkRun.id));
    }

    const idsB = await batchTasks(pB, 101, acctB.principalId);
    const fB = await fileBulkSession(acctB, {
      targetType: 'task.access', targetIds: idsB, change: { restricted: true },
    });
    expect(fB.status).toBe(202);
    const decB = await decide(ADMIN, String(fB.json.approval.id), 'approve', {
      shownDigest: await readDigest(ADMIN, String(fB.json.approval.id)),
    });
    expect(decB.status).toBe(202);
    const runIdB = String(decB.json.bulkRun.id);

    // Concurrent serialized admission attempt of all 3 runs for acctA:
    // Because admitQueuedRun serializes via pg_advisory_xact_lock(requester_account_id) inside a txn,
    // AT MOST 2 enter 'running' and the 3rd returns ACCOUNT_RUN_LIMIT_REACHED and stays 'queued'!
    const admitResults = await Promise.all(runIdsA.map(async (rid) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const res = await bulkChangeApplyWorker.admitQueuedRun(c, rid);
        await c.query('COMMIT');
        return res;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        c.release();
      }
    }));

    const admittedCount = admitResults.filter((r) => r.admitted).length;
    const refusedRuns = admitResults.filter((r) => !r.admitted);
    expect(admittedCount).toBe(2);
    expect(refusedRuns.length).toBe(1);
    expect(refusedRuns[0].reason).toBe('ACCOUNT_RUN_LIMIT_REACHED');
    expect(refusedRuns[0].runningCount).toBe(2);

    // Also prove queued 4th run under acctA did not count before running (refused run is still 'queued', runningCount = 2)
    const statusMap = new Map<string, string>();
    const dbRuns = (await pool.query(
      `SELECT id::text AS id, status FROM approval_bulk_runs WHERE id = ANY($1::uuid[])`,
      [runIdsA],
    )).rows;
    dbRuns.forEach((r: any) => statusMap.set(String(r.id), String(r.status)));
    const queuedRunId = [...statusMap.entries()].find(([, s]) => s === 'queued')?.[0]!;
    const runningRunIds = [...statusMap.entries()].filter(([, s]) => s === 'running').map(([id]) => id);
    expect(runningRunIds.length).toBe(2);
    expect(queuedRunId).toBeTruthy();

    // Re-trying queuedRunId via real admitQueuedRun still refuses while 2 are running
    const retryClient = await pool.connect();
    try {
      await retryClient.query('BEGIN');
      const retry = await bulkChangeApplyWorker.admitQueuedRun(retryClient, queuedRunId);
      await retryClient.query('COMMIT');
      expect(retry.admitted).toBe(false);
      expect(retry.reason).toBe('ACCOUNT_RUN_LIMIT_REACHED');
      expect(retry.runningCount).toBe(2);

      // Account B is NOT blocked by Account A's 2 running runs!
      await retryClient.query('BEGIN');
      const admitB = await bulkChangeApplyWorker.admitQueuedRun(retryClient, runIdB);
      await retryClient.query('COMMIT');
      expect(admitB.admitted).toBe(true);
    } finally {
      retryClient.release();
    }

    // Complete one of acctA's running runs, then verify queuedRunId is admitted!
    await pool.query(`UPDATE approval_bulk_runs SET status = 'completed', finished_at = NOW() WHERE id = $1`, [runningRunIds[0]]);
    const afterClient = await pool.connect();
    try {
      await afterClient.query('BEGIN');
      const nowAdmitted = await bulkChangeApplyWorker.admitQueuedRun(afterClient, queuedRunId);
      await afterClient.query('COMMIT');
      expect(nowAdmitted.admitted).toBe(true);
    } finally {
      afterClient.release();
    }

    // Mark remaining test runs failed so B7 worker ticks don't pick them up unintentionally
    await pool.query(
      `UPDATE approval_bulk_runs SET status = 'failed', finished_at = NOW(), last_error = 'TEST_CLEANUP'
        WHERE id = ANY($1::uuid[]) AND status IN ('queued', 'running')`,
      [[...runIdsA, runIdB]],
    );
  });

  it('B7 (E1083 Condition #6, (C1), (C2)): scoped bulkRunId arm, async 105-item Group-owned task.account_owner apply, (C1) drift, and (C2) mid-run halts', async () => {
    // 1. Direct verification of the `bulkRunId` arm in `assertDecisionEvidence`:
    // Set up a pending -> approved async Group-owned task.account_owner bulk run (105 items)
    const pGrp = await project(OWNER, `Async Grp Owner ${tag()}`);
    const srcGroup = await ownedGroup(OWNER);
    await pool.query(`UPDATE projects SET owner_principal_id = $1 WHERE id = $2`, [srcGroup, pGrp]);
    const grpTaskIds = await batchTasks(pGrp, 105);

    const fAsync = await fileBulkSession(OWNER, {
      targetType: 'task.account_owner',
      targetIds: grpTaskIds,
      change: { accountOwnerPrincipalId: USER_B.principalId },
    });
    expect(fAsync.status).toBe(202);
    const asyncAppId = String(fAsync.json.approval.id);
    const dAsync = await readDigest(ROOT, asyncAppId);
    const decAsync = await decide(ROOT, asyncAppId, 'approve', { shownDigest: dAsync });
    expect(decAsync.status).toBe(202);
    expect(decAsync.json.approval.change.appliedAt).toBeNull();
    const runId = String(decAsync.json.bulkRun.id);

    // Negative and positive cases of `assertDecisionEvidence` scoped `bulkRunId` arm (lines 59-92 of decisionEvidence.ts):
    const rawStepUp = (await approvalRow(asyncAppId)).decision_step_up;
    const stepUpEvidenceObj = typeof rawStepUp === 'string' ? JSON.parse(rawStepUp) : rawStepUp;
    const stepUpTokenId = String(stepUpEvidenceObj.tokenId);
    const cNeg = await pool.connect();
    try {
      // 1. Invalid UUID bulkRunId -> refused line 61
      await expect(assertDecisionEvidence(cNeg, {
        tokenId: stepUpTokenId, method: 'password', approvalId: asyncAppId,
        deciderPrincipalId: ROOT.principalId, bulkRunId: 'not-a-uuid',
      })).rejects.toThrow(/invalid bulkRunId/i);

      // 2. Run still `'queued'` -> refused line 89 (`active leased bulk run`)
      await expect(assertDecisionEvidence(cNeg, {
        tokenId: stepUpTokenId, method: 'password', approvalId: asyncAppId,
        deciderPrincipalId: ROOT.principalId, bulkRunId: runId,
      })).rejects.toThrow(/active leased bulk run/i);

      // 3. Running with expired lease -> refused line 89
      await pool.query(
        `UPDATE approval_bulk_runs
            SET status = 'running', started_at = NOW(), worker_lease_until = NOW() - INTERVAL '5 seconds'
          WHERE id = $1`,
        [runId],
      );
      await expect(assertDecisionEvidence(cNeg, {
        tokenId: stepUpTokenId, method: 'password', approvalId: asyncAppId,
        deciderPrincipalId: ROOT.principalId, bulkRunId: runId,
      })).rejects.toThrow(/active leased bulk run/i);

      // 4. Active lease + non-interactive (`provenance = 'grace'`) step-up -> refused line 69
      await pool.query(
        `UPDATE approval_bulk_runs SET worker_lease_until = NOW() + INTERVAL '60 seconds' WHERE id = $1`,
        [runId],
      );
      await pool.query(
        `UPDATE step_up_tokens
            SET provenance = 'grace',
                authenticated_at = COALESCE(authenticated_at, NOW()),
                source_token_id = COALESCE(source_token_id, id),
                shown_digest = COALESCE(shown_digest, $2)
          WHERE id = $1`,
        [stepUpTokenId, dAsync],
      );
      await expect(assertDecisionEvidence(cNeg, {
        tokenId: stepUpTokenId, method: 'password', approvalId: asyncAppId,
        deciderPrincipalId: ROOT.principalId, bulkRunId: runId,
      })).rejects.toThrow(/consumed interactive/i);

      // 5. Restore interactive provenance -> positive case resolves cleanly!
      await pool.query(`UPDATE step_up_tokens SET provenance = 'interactive', source_token_id = NULL WHERE id = $1`, [stepUpTokenId]);
      await expect(assertDecisionEvidence(cNeg, {
        tokenId: stepUpTokenId, method: 'password', approvalId: asyncAppId,
        deciderPrincipalId: ROOT.principalId, bulkRunId: runId,
      })).resolves.toBeUndefined();

      // 6. Wrong decider or already-applied approval -> refused line 82
      await expect(assertDecisionEvidence(cNeg, {
        tokenId: stepUpTokenId, method: 'password', approvalId: asyncAppId,
        deciderPrincipalId: ADMIN.principalId, bulkRunId: runId,
      })).rejects.toBeInstanceOf(DecisionEvidenceError);

      // Reset run cleanly back to `'queued'` for the worker chunks below
      await pool.query(
        `UPDATE approval_bulk_runs SET status = 'queued', started_at = NULL, worker_lease_until = NULL WHERE id = $1`,
        [runId],
      );
    } finally {
      cNeg.release();
    }

    // Now drive REAL worker `processOneChunk()` for all 105 Group-owned task.account_owner items:
    // Chunk 1 -> 100 items, Chunk 2 -> 5 items (completes run & stamps approvals.applied_at!)
    const w1 = await bulkChangeApplyWorker.processOneChunk();
    expect(w1.worked).toBe(true);
    expect(w1.runId).toBe(runId);
    expect(w1.status).toBe('running');

    const midRow = (await pool.query(`SELECT applied_count, status FROM approval_bulk_runs WHERE id = $1`, [runId])).rows[0];
    expect(Number(midRow.applied_count)).toBe(100);
    expect((await approvalRow(asyncAppId)).applied_at).toBeNull();

    const w2 = await bulkChangeApplyWorker.processOneChunk();
    expect(w2.worked).toBe(true);
    expect(w2.runId).toBe(runId);
    expect(w2.status).toBe('completed');

    const finalRun = (await pool.query(`SELECT * FROM approval_bulk_runs WHERE id = $1`, [runId])).rows[0];
    expect(Number(finalRun.applied_count)).toBe(105);
    expect(Number(finalRun.failed_count)).toBe(0);
    expect((await approvalRow(asyncAppId)).applied_at).toBeTruthy();

    const updatedOwners = Number((await pool.query(
      `SELECT COUNT(*)::int AS n FROM tasks WHERE id = ANY($1::uuid[]) AND account_owner_principal_id = $2`,
      [grpTaskIds, USER_B.principalId],
    )).rows[0].n);
    expect(updatedOwners).toBe(105);

    // 2. (C1) Drift tolerance on sync <=100 path: 1 drifted task -> skipped_drifted (TARGET_CHANGED), other 4 applied!
    const pDrift = await project(OWNER, `Drift Proj ${tag()}`);
    const driftIds = await batchTasks(pDrift, 5);
    const fDrift = await fileBulkSession(OWNER, {
      targetType: 'task.access', targetIds: driftIds, change: { restricted: true },
    });
    expect(fDrift.status).toBe(202);
    const driftAppId = String(fDrift.json.approval.id);
    // Mutate driftIds[2] directly via attributed access route so its live state !== snapshot beforeState
    const driftMut = await call(OWNER, 'PATCH', `/tasks/${driftIds[2]}/access`, { restricted: true, reason: REASON });
    expect(driftMut.status).toBe(200);
    const dDrift = await readDigest(ADMIN, driftAppId);
    const decDrift = await decide(ADMIN, driftAppId, 'approve', { shownDigest: dDrift });
    expect(decDrift.status).toBe(200);
    expect(decDrift.json.approval.status).toBe('approved');
    const driftItems = (await pool.query(
      `SELECT object_id::text AS id, apply_status, error_code FROM approval_bulk_items WHERE approval_id = $1 ORDER BY ordinal ASC`,
      [driftAppId],
    )).rows;
    expect(driftItems.filter((r: any) => r.apply_status === 'applied').length).toBe(4);
    const skippedDrift = driftItems.find((r: any) => r.id === driftIds[2]);
    expect(skippedDrift.apply_status).toBe('skipped_drifted');
    expect(skippedDrift.error_code).toBe('TARGET_CHANGED');

    // 3. (C2) Mid-run halts:
    // Case A: DECIDER_SESSION_ENDED between Chunk 1 and Chunk 2
    const deciderSessionEnded = await person('c2-sess', 'operator');
    const pC2A = await project(OWNER, `C2 Sess Proj ${tag()}`);
    const c2aIds = await batchTasks(pC2A, 105);
    const fC2A = await fileBulkSession(OWNER, {
      targetType: 'task.roles', targetIds: c2aIds, change: { shepherdPrincipalId: USER_B.principalId },
    });
    expect(fC2A.status).toBe(202);
    const idC2A = String(fC2A.json.approval.id);
    const decC2A = await decide(deciderSessionEnded, idC2A, 'approve', {
      shownDigest: await readDigest(deciderSessionEnded, idC2A),
    });
    expect(decC2A.status).toBe(202);
    const runC2A = String(decC2A.json.bulkRun.id);

    const chunk1A = await bulkChangeApplyWorker.processOneChunk();
    expect(chunk1A.runId).toBe(runC2A);
    expect(chunk1A.status).toBe('running');

    // Revoke decider's stored login session before Chunk 2
    await pool.query(`UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1`, [deciderSessionEnded.sessionId]);
    const chunk2A = await bulkChangeApplyWorker.processOneChunk();
    expect(chunk2A.runId).toBe(runC2A);
    expect(chunk2A.status).toBe('failed');
    const haltedRowA = (await pool.query(`SELECT status, last_error, applied_count FROM approval_bulk_runs WHERE id = $1`, [runC2A])).rows[0];
    expect(haltedRowA.status).toBe('failed');
    expect(String(haltedRowA.last_error)).toContain('DECIDER_SESSION_ENDED');
    expect(Number(haltedRowA.applied_count)).toBe(100);
    const remainingCancelledA = Number((await pool.query(
      `SELECT COUNT(*)::int AS n FROM approval_bulk_items WHERE approval_id = $1 AND apply_status = 'cancelled' AND error_code = 'DECIDER_SESSION_ENDED'`, [idC2A],
    )).rows[0].n);
    expect(remainingCancelledA).toBe(5);

    // Case B: DECIDER_STANDING_LOWERED between Chunk 1 and Chunk 2 (admin demoted to user & does not own project)
    const deciderDemoted = await person('c2-demote', 'operator');
    const pC2B = await project(OWNER, `C2 Demote Proj ${tag()}`);
    const c2bIds = await batchTasks(pC2B, 105);
    const fC2B = await fileBulkSession(OWNER, {
      targetType: 'task.roles', targetIds: c2bIds, change: { shepherdPrincipalId: USER_C.principalId },
    });
    expect(fC2B.status).toBe(202);
    const idC2B = String(fC2B.json.approval.id);
    const decC2B = await decide(deciderDemoted, idC2B, 'approve', {
      shownDigest: await readDigest(deciderDemoted, idC2B),
    });
    expect(decC2B.status).toBe(202);
    const runC2B = String(decC2B.json.bulkRun.id);

    const chunk1B = await bulkChangeApplyWorker.processOneChunk();
    expect(chunk1B.runId).toBe(runC2B);
    expect(chunk1B.status).toBe('running');

    // Demote decider principal & session snapshot to plain 'user' (still active, session still open, but standing lost!)
    await pool.query(`UPDATE principals SET role = 'user' WHERE id = $1`, [deciderDemoted.principalId]);
    await pool.query(`UPDATE auth_sessions SET role_snapshot = 'user' WHERE id = $1`, [deciderDemoted.sessionId]);
    const chunk2B = await bulkChangeApplyWorker.processOneChunk();
    expect(chunk2B.runId).toBe(runC2B);
    expect(chunk2B.status).toBe('failed');
    const haltedRowB = (await pool.query(`SELECT status, last_error, applied_count FROM approval_bulk_runs WHERE id = $1`, [runC2B])).rows[0];
    expect(haltedRowB.status).toBe('failed');
    expect(String(haltedRowB.last_error)).toContain('DECIDER_STANDING_LOWERED');
    expect(Number(haltedRowB.applied_count)).toBe(100);
  });

  it('B8 (5f3ef9f2 + E1083 S2): MCP relayhall_access_request preview_bulk, file_bulk, status, bulk_items & live driftSummary', async () => {
    const owner = await person('mcp-owner', 'user');
    const conn = await connectorOf(owner, { scopes: 'parent', objects: 'parent' });
    const p = await project(owner, `MCP Bulk Roles ${tag()}`);
    const p2 = await project(owner, `MCP Bulk Roles P2 ${tag()}`);
    const phOpen = await phase(owner, p, 'Open Phase');
    const phHidden = await phase(owner, p2, 'Hidden Phase');
    const t1 = await task(owner, p, phOpen, 'MCP Role T1');
    const t2 = await task(owner, p2, phHidden, 'MCP Role T2');
    const tCompleted = await task(owner, p, phOpen, 'MCP Completed');
    const tGuard = await task(owner, p, phOpen, 'MCP Guarded');
    await pool.query(`UPDATE tasks SET status = 'in-progress' WHERE id = $1`, [t2]);
    await pool.query(`UPDATE tasks SET status = 'completed' WHERE id = $1`, [tCompleted]);
    await pool.query(`UPDATE tasks SET owner_principal_id = $2 WHERE id = $1`, [tGuard, USER_B.principalId]);

    // Bootstrap MCP work plane on conn
    const boot = await mcpCall(conn, 'relayhall_brief_compile', { session: true });
    expect(boot.status).toBe(200);
    expect(boot.json?.result?.isError).toBeFalsy();

    // 1. MCP preview_bulk for multi-task task.roles (skips completed & G(Task) conflict)
    const prevMcp = await mcpCall(conn, 'relayhall_access_request', {
      action: 'preview_bulk',
      targetType: 'task.roles',
      targetIds: [t1, t2, tCompleted, tGuard],
      onIneligible: 'skip',
      change: { verifierPrincipalId: USER_B.principalId },
    });
    expect(prevMcp.status).toBe(200);
    expect(prevMcp.json?.result?.isError).toBeFalsy();
    const prevBody = JSON.parse(String(prevMcp.json.result.content[0].text));
    expect(prevBody.eligible).toBe(true);
    expect(prevBody.actionableCount).toBe(2);
    expect(prevBody.skippedCounts.ineligible).toBe(2);
    expect(typeof prevBody.previewHash).toBe('string');

    // 2. MCP file_bulk with expectedPreviewHash
    const fileMcp = await mcpCall(conn, 'relayhall_access_request', {
      action: 'file_bulk',
      targetType: 'task.roles',
      targetIds: [t1, t2, tCompleted, tGuard],
      onIneligible: 'skip',
      expectedPreviewHash: prevBody.previewHash,
      change: { verifierPrincipalId: USER_B.principalId },
      reason: REASON,
    });
    expect(fileMcp.status).toBe(200);
    expect(fileMcp.json?.result?.isError).toBeFalsy();
    const fileBody = JSON.parse(String(fileMcp.json.result.content[0].text));
    const approvalId = String(fileBody.approval.id);
    expect(fileBody.approval.bulkSummary.actionableCount).toBe(2);
    expect(fileBody.approval.bulkSummary.verifierFlags).toBeUndefined();

    // 3. Check live driftSummary on GET /approvals/:id after mutating t1 directly
    const beforeDrift = await call(ADMIN, 'GET', `/approvals/${approvalId}`);
    expect(beforeDrift.status).toBe(200);
    expect(beforeDrift.json.approval.change.driftSummary).toEqual({ leftSnapshotCount: 0, newlyMatchingCount: null });

    await pool.query(`UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1`, [t1, USER_C.principalId]);
    const afterDrift = await call(ADMIN, 'GET', `/approvals/${approvalId}`);
    expect(afterDrift.status).toBe(200);
    expect(afterDrift.json.approval.change.driftSummary).toEqual({ leftSnapshotCount: 1, newlyMatchingCount: null });

    // 4. MCP status returns summary/counts without dumping full list; bulk_items returns both readable items
    const statusMcp = await mcpCall(conn, 'relayhall_access_request', { action: 'status', approvalId });
    expect(statusMcp.status).toBe(200);
    const statusBody = JSON.parse(String(statusMcp.json.result.content[0].text));
    expect(statusBody.approval.bulkTargetCount).toBe(4);
    expect(statusBody.approval.bulkSummary.actionableCount).toBe(2);

    const itemsFull = await mcpCall(conn, 'relayhall_access_request', {
      action: 'bulk_items',
      approvalId,
      limit: 2,
      filter: 'actionable',
    });
    expect(itemsFull.status).toBe(200);
    const itemsFullBody = JSON.parse(String(itemsFull.json.result.content[0].text));
    expect(itemsFullBody.visibleMatchingCount).toBe(2);
    expect(itemsFullBody.omittedUnreadableCount).toBe(0);
    expect(itemsFullBody.items.map((x: any) => x.objectId).sort()).toEqual([t1, t2].sort());

    // 5. Remove owner's read access to p2 -> t2 disappears from both MCP bulk_items and status sampleItems
    await pool.query(`UPDATE projects SET owner_principal_id = $2, visibility = 'private' WHERE id = $1`, [p2, OWNER.principalId]);
    await pool.query(
      `UPDATE tasks SET shepherd_principal_id = $2, creator_principal_id = NULL, owner_principal_id = NULL, account_owner_principal_id = NULL WHERE id = $1`,
      [t2, OWNER.principalId],
    );
    await pool.query(
      `DELETE FROM grants WHERE grantee_type = 'principal' AND grantee_id = $1 AND resource_id = ANY($2::uuid[])`,
      [owner.principalId, [p2, phHidden, t2]],
    );
    const itemsRedacted = await mcpCall(conn, 'relayhall_access_request', {
      action: 'bulk_items',
      approvalId,
      filter: 'actionable',
    });
    expect(itemsRedacted.status).toBe(200);
    const itemsRedactedBody = JSON.parse(String(itemsRedacted.json.result.content[0].text));
    expect(itemsRedactedBody.visibleMatchingCount).toBe(1);
    expect(itemsRedactedBody.omittedUnreadableCount).toBe(1);
    expect(itemsRedactedBody.items.map((x: any) => x.objectId)).toEqual([t1]);

    const statusRedacted = await mcpCall(conn, 'relayhall_access_request', { action: 'status', approvalId });
    expect(statusRedacted.status).toBe(200);
    const statusRedactedBody = JSON.parse(String(statusRedacted.json.result.content[0].text));
    expect(statusRedactedBody.approval.bulkSummary.omittedUnreadableCount).toBeGreaterThanOrEqual(1);
    expect(statusRedactedBody.approval.bulkSummary.sampleItems.some((s: any) => s.objectId === t2)).toBe(false);

    // Clean withdraw
    const wd = await mcpCall(conn, 'relayhall_access_request', { action: 'withdraw', approvalId });
    expect(wd.status).toBe(200);
    expect(JSON.parse(String(wd.json.result.content[0].text)).approval.status).toBe('lapsed');
  });

  it('B9 (E1157 Q1-Q4 A + TRM v1.4 E1113): multi-task task.roles REST/MCP/CLI parity, review-mover & intended-assignee guards, self-approval, and negative UUIDs', async () => {
    const owner = await person('b9-owner', 'user');
    const conn = await connectorOf(owner, { scopes: 'parent', objects: 'parent' });
    const defaultVerifier = await person('b9-def-v', 'user');
    const nonDefaultVerifier = await person('b9-nondef-v', 'user');
    const humanMover = await person('b9-mover', 'user');
    const intendedAssignee = await person('b9-intended', 'user');

    // Create project with defaultVerifier (TRM Q3 B allows only defaultVerifier on direct relayhall_task_roles_set)
    const pRes = await call(owner, 'POST', '/projects', { name: `B9 Proj ${tag()}` });
    expect(pRes.status).toBe(201);
    const pId = String(pRes.json.project.id);
    const rev = String(pRes.json.project.revision);
    const dvRes = await call(owner, 'PUT', `/projects/${pId}/default-verifier`, { principalId: defaultVerifier.principalId }, { 'If-Match': rev });
    expect(dvRes.status).toBe(200);

    const t1 = await task(owner, pId, null, 'B9 T1');
    const t2 = await task(owner, pId, null, 'B9 T2');
    const tMoved = await task(owner, pId, null, 'B9 Moved To Review');
    const tIntended = await task(owner, pId, null, 'B9 Intended Assignee');
    const tDrift = await task(owner, pId, null, 'B9 Drift After File');

    await grantRead(humanMover.principalId, 'task', [tMoved, tDrift], owner.principalId);
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, 'task', $2::uuid, 'write', $3), ('principal', $1, 'task', $4::uuid, 'write', $3)
       ON CONFLICT DO NOTHING`,
      [humanMover.principalId, tMoved, owner.principalId, tDrift],
    );

    // Move tMoved into 'review' by humanMover -> server-written task.transitioned puts humanMover in currentRoundReviewMoversSql
    const moveRes = await call(humanMover, 'PATCH', `/tasks/${tMoved}`, { status: 'review' });
    expect(moveRes.status).toBe(200);

    // Set intended_assignee_principal_id on tIntended -> TRM 214 conflict if appointed Verifier
    await pool.query(`UPDATE tasks SET intended_assignee_principal_id = $2 WHERE id = $1`, [tIntended, intendedAssignee.principalId]);

    await mcpCall(conn, 'relayhall_brief_compile', { session: true });

    // 1. TRM Q3 B remains enforced on direct relayhall_task_roles_set, while E1157 Q3 A permits proposing nonDefaultVerifier over relayhall_access_request
    const directNonDef = await mcpCall(conn, 'relayhall_task_roles_set', {
      task: t1,
      verifierPrincipalId: nonDefaultVerifier.principalId,
    });
    expect(directNonDef.json?.result?.isError).toBe(true);
    expect(directNonDef.text).toContain('VERIFIER_NOT_ALLOWED');

    // 2. TRM v1.4 human mover-into-review is blocked in preview_bulk & file_bulk (VERIFIER_IN_GUARD_CHAIN)
    const moverPrevReject = await mcpCall(conn, 'relayhall_access_request', {
      action: 'preview_bulk',
      targetType: 'task.roles',
      targetIds: [t1, tMoved],
      onIneligible: 'reject',
      change: { verifierPrincipalId: humanMover.principalId },
    });
    expect(moverPrevReject.json?.result?.isError).toBe(true);
    expect(moverPrevReject.text).toContain('VERIFIER_IN_GUARD_CHAIN');

    const moverPrevSkip = await mcpCall(conn, 'relayhall_access_request', {
      action: 'preview_bulk',
      targetType: 'task.roles',
      targetIds: [t1, tMoved],
      onIneligible: 'skip',
      change: { verifierPrincipalId: humanMover.principalId },
    });
    const moverPrevBody = JSON.parse(String(moverPrevSkip.json.result.content[0].text));
    expect(moverPrevBody.actionableCount).toBe(1);
    expect(moverPrevBody.verifierFlags.guardChainConflictCount).toBe(1);

    // 3. intended_assignee_principal_id conflict blocked at preview/filing (CLAIMANT_VERIFIER_CONFLICT)
    const intendedConflict = await call(owner, 'POST', '/approvals/requests/preview-bulk', {
      targetType: 'task.roles',
      targetIds: [tIntended],
      onIneligible: 'reject',
      change: { verifierPrincipalId: intendedAssignee.principalId },
    });
    expect([intendedConflict.status, intendedConflict.json?.code]).toEqual([409, 'CLAIMANT_VERIFIER_CONFLICT']);

    // 4. Negative UUID checks across REST & MCP (404 / 422, never 500)
    const badIdItems = await call(ADMIN, 'GET', '/approvals/not-a-uuid/bulk-items');
    expect([badIdItems.status, badIdItems.json?.code]).toEqual([404, 'APPROVAL_NOT_FOUND']);
    const badBearerItems = await call(conn, 'GET', '/delegation/access-requests/not-a-uuid/bulk-items');
    expect([badBearerItems.status, badBearerItems.json?.code]).toEqual([404, 'APPROVAL_NOT_FOUND']);
    const badMcpTargetIds = await mcpCall(conn, 'relayhall_access_request', {
      action: 'preview_bulk',
      targetType: 'task.roles',
      targetIds: ['not-a-uuid'],
      change: { verifierPrincipalId: nonDefaultVerifier.principalId },
    });
    expect(badMcpTargetIds.json?.result?.isError).toBe(true);
    expect(badMcpTargetIds.text).toContain('INVALID_ACCESS_REQUEST');

    // 5. Real CLI subprocess parity: preview-bulk -> file-bulk -> bulk-items against live Express + PG16
    const { spawn } = require('child_process');
    const fs = require('fs');
    const os = require('os');
    const pathMod = require('path');
    const tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'rh-cli-bulk-'));
    const changeFile = pathMod.join(tmpDir, 'change.json');
    fs.writeFileSync(changeFile, JSON.stringify({ verifierPrincipalId: humanMover.principalId }), 'utf-8');
    const cliToken = conn.headers.Authorization.slice('Bearer '.length);
    const cliPath = pathMod.resolve(__dirname, '../../../cli/relayhall');
    const runCli = (args: string[]): Promise<{ status: number; stdout: string; stderr: string }> =>
      new Promise((resolve, reject) => {
        const child = spawn('python3', [cliPath, '--api', origin, '--token', cliToken, ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
        child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
        child.once('error', reject);
        child.once('close', (code: number | null) => resolve({ status: code ?? -1, stdout, stderr }));
      });

    try {
      const cliPrev = await runCli([
        'access-request', 'preview-bulk',
        '--target-type', 'task.roles',
        '--target-ids', `${t1},${tDrift}`,
        '--change-file', changeFile,
      ]);
      expect({ status: cliPrev.status, stderr: cliPrev.stderr }).toEqual({ status: 0, stderr: '' });
      const cliPrevJson = JSON.parse(cliPrev.stdout);
      expect(cliPrevJson.actionableCount).toBe(2);

      const cliFile = await runCli([
        'access-request', 'file-bulk',
        '--target-type', 'task.roles',
        '--target-ids', `${t1},${tDrift}`,
        '--change-file', changeFile,
        '--expected-preview-hash', cliPrevJson.previewHash,
        '--reason', REASON,
      ]);
      expect({ status: cliFile.status, stderr: cliFile.stderr }).toEqual({ status: 0, stderr: '' });
      const cliFileJson = JSON.parse(cliFile.stdout);
      const approvalId = String(cliFileJson.approval.id);

      const cliItems = await runCli([
        'access-request', 'bulk-items', approvalId, '--filter', 'actionable',
      ]);
      expect({ status: cliItems.status, stderr: cliItems.stderr }).toEqual({ status: 0, stderr: '' });
      expect(JSON.parse(cliItems.stdout).visibleMatchingCount).toBe(2);

      // 6. Post-filing drift: humanMover moves tDrift into 'review' -> (C1) skips tDrift as VERIFIER_IN_GUARD_CHAIN while t1 applies!
      const driftMove = await call(humanMover, 'PATCH', `/tasks/${tDrift}`, { status: 'review' });
      expect(driftMove.status).toBe(200);

      const digest = await readDigest(ADMIN, approvalId);
      const approved = await decide(ADMIN, approvalId, 'approve', { shownDigest: digest });
      expect(approved.status).toBe(200);

      const row1 = (await pool.query('SELECT verifier_principal_id FROM tasks WHERE id = $1', [t1])).rows[0];
      const rowDrift = (await pool.query('SELECT verifier_principal_id FROM tasks WHERE id = $1', [tDrift])).rows[0];
      expect(String(row1.verifier_principal_id)).toBe(humanMover.principalId);
      expect(String(rowDrift.verifier_principal_id)).toBe(defaultVerifier.principalId);

      const itemRows = (await pool.query(
        `SELECT object_id::text AS id, apply_status, error_code, error_detail FROM approval_bulk_items WHERE approval_id = $1 ORDER BY ordinal`,
        [approvalId],
      )).rows;
      const byId = Object.fromEntries(itemRows.map((r: any) => [r.id, r]));
      expect(byId[t1].apply_status).toBe('applied');
      expect(byId[tDrift].apply_status).toBe('skipped_drifted');
      expect(byId[tDrift].error_code).toBe('TARGET_CHANGED');
      expect(byId[tDrift].error_detail).toBe('VERIFIER_IN_GUARD_CHAIN');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 7. Multi-task self-approval: owner deciding own request (case a) & setting owner as verifier (case d) refused 403 SELF_DECISION_REFUSED,
    //    while stored-session ADMIN self-approval (verifier = ADMIN) succeeds and stamps selfApproved: true + selfCases: ['d'].
    const selfOwnerFile = await fileBulkSession(owner, {
      targetType: 'task.roles',
      targetIds: [t2],
      change: { verifierPrincipalId: nonDefaultVerifier.principalId },
    });
    expect(selfOwnerFile.status).toBe(202);
    const selfOwnerId = String(selfOwnerFile.json.approval.id);
    const selfOwnerDigest = await readDigest(owner, selfOwnerId);
    const selfRefused = await decide(owner, selfOwnerId, 'approve', { shownDigest: selfOwnerDigest });
    expect([selfRefused.status, selfRefused.json?.code]).toEqual([403, 'SELF_DECISION_REFUSED']);
    await call(owner, 'POST', `/approvals/${selfOwnerId}/withdraw`);

    const adminSelfFile = await mcpCall(conn, 'relayhall_access_request', {
      action: 'file_bulk',
      targetType: 'task.roles',
      targetIds: [t1, t2],
      change: { verifierPrincipalId: ADMIN.principalId },
      reason: REASON,
    });
    expect(adminSelfFile.json?.result?.isError).toBeFalsy();
    const adminSelfId = String(JSON.parse(String(adminSelfFile.json.result.content[0].text)).approval.id);
    const adminSelfDigest = await readDigest(ADMIN, adminSelfId);
    const adminSelfDec = await decide(ADMIN, adminSelfId, 'approve', { shownDigest: adminSelfDigest });
    expect(adminSelfDec.status).toBe(200);
    const appEvent = (await pool.query(
      `SELECT metadata FROM approval_events WHERE approval_id = $1 AND action = 'approval.approved' LIMIT 1`,
      [adminSelfId],
    )).rows[0];
    expect(appEvent.metadata.selfApproved).toBe(true);
    expect(appEvent.metadata.selfCases).toContain('d');
  });

  it('B10 (E1190 S3, delta v2 B3): bulk task.roles judges the Verifier role profile Connector rule per item: preview refuses, apply drift skips, a race-only refusal ends failed with the code', async () => {
    const CODE = 'VERIFIER_PROFILE_CONNECTOR_MISMATCH';
    const owner = await person('b10-owner', 'user');
    const nextVerifier = await person('b10-next-v', 'user');
    const pRes = await call(owner, 'POST', '/projects', { name: `B10 Proj ${tag()}` });
    expect(pRes.status).toBe(201);
    const pId = String(pRes.json.project.id);
    const connectorPrincipal = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', 'user', $2, 'S3 bulk drill', $3::jsonb) RETURNING id`,
      [`b10-conn-${tag()}`, owner.principalId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
    const serviceId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version)
       VALUES ($1, $2, $2, 'connector', 'published', $3, 1)`, [serviceId, `b10-${tag()}`, connectorPrincipal]);
    await pool.query(`INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, '{"options":[]}'::jsonb, $2)`,
      [serviceId, 'e'.repeat(64)]);
    const withVerifier = async (title: string): Promise<string> => {
      const id = await task(owner, pId, null, title);
      await pool.query('UPDATE tasks SET verifier_principal_id = $2 WHERE id = $1', [id, connectorPrincipal]);
      return id;
    };
    const addProfile = (id: string) => pool.query(
      `INSERT INTO task_role_profiles (task_id, role, service_id, descriptor_version) VALUES ($1, 'verifier', $2, 1)`, [id, serviceId]);

    // Preview: an item whose Verifier profile names its current Connector Verifier is refused by the same code.
    const tPreview = await withVerifier('B10 preview');
    await addProfile(tPreview);
    const preview = await call(owner, 'POST', '/approvals/requests/preview-bulk', {
      targetType: 'task.roles', targetIds: [tPreview], onIneligible: 'reject', change: { verifierPrincipalId: nextVerifier.principalId },
    });
    expect([preview.status, preview.json?.code]).toEqual([422, CODE]);

    // Apply: filed clean; then one item drifts (profile added) and one item is a race the judge did not see.
    const tApplied = await withVerifier('B10 applied');
    const tDrift = await withVerifier('B10 drift');
    const tRace = await withVerifier('B10 race');
    const filed = await fileBulkSession(owner, {
      targetType: 'task.roles', targetIds: [tApplied, tDrift, tRace], change: { verifierPrincipalId: nextVerifier.principalId },
    });
    expect(filed.status).toBe(202);
    const approvalId = String(filed.json.approval.id);
    await addProfile(tDrift);
    await addProfile(tRace);
    const { changeRequestService } = require('../services/ChangeRequestService');
    const original = changeRequestService.taskRoleProblem.bind(changeRequestService);
    const spy = jest.spyOn(changeRequestService, 'taskRoleProblem').mockImplementation(
      async (...args: any[]) => (String(args[1]).toLowerCase() === tRace.toLowerCase() ? null : original(...args)));
    try {
      const digest = await readDigest(ADMIN, approvalId);
      const approved = await decide(ADMIN, approvalId, 'approve', { shownDigest: digest });
      expect(approved.status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    const items = (await pool.query(
      `SELECT object_id::text AS id, apply_status, error_code, error_detail FROM approval_bulk_items WHERE approval_id = $1`, [approvalId])).rows;
    const byId = Object.fromEntries(items.map((r: any) => [r.id, r]));
    expect(byId[tApplied].apply_status).toBe('applied');
    expect([byId[tDrift].apply_status, byId[tDrift].error_detail]).toEqual(['skipped_drifted', CODE]);
    expect([byId[tRace].apply_status, byId[tRace].error_code]).toEqual(['failed', CODE]);
    const verifiers = (await pool.query('SELECT id::text AS id, verifier_principal_id::text AS v FROM tasks WHERE id = ANY($1::uuid[])',
      [[tApplied, tDrift, tRace]])).rows;
    const vById = Object.fromEntries(verifiers.map((r: any) => [r.id, r.v]));
    expect([vById[tApplied], vById[tDrift], vById[tRace]]).toEqual([nextVerifier.principalId, connectorPrincipal, connectorPrincipal]);
  });
});
