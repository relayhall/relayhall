/**
 * Card f61b7d64 (owner ruling E1375, "Owner and admins"):
 * RESTORE A SOFT-DELETED REPORT.
 *
 * Proves on a disposable PostgreSQL across REST, MCP and CLI:
 *  1. Authority: only the Report's owner side (author, account owner, or per
 *     E1252 the Account behind a Connector or Agent author — even unprojected
 *     with NULL account_owner and even after the Agent is terminated/revoked)
 *     and administrators may restore a soft-deleted Report (within delegated
 *     own() write caps and reports:write scope). Every non-owner — including
 *     grant readers, write-grant holders, Project owner (non-Report-owner),
 *     Project readers, Task Shepherd/Verifier/evidence readers and strangers —
 *     receives concealed 404 when deleted (identical bytes to never-existed)
 *     and 403 REPORT_RESTORE_FORBIDDEN when live; owners/admins calling restore
 *     on a live Report (or retrying a completed restore) receive 409
 *     REPORT_NOT_DELETED.
 *  2. Regain-read list parity: the `readers` list returned by restore matches
 *     1-for-1 the real set of active principals who can actually read via
 *     `GET /reports/:id` afterwards (across all 4 admission arms + Connectors
 *     + admins), with `retainedAccessWhileDeleted` separating owners/admins
 *     from principals whose access was hidden while deleted.
 *  3. Removed-while-deleted stays gone: revoking a grant, removing a Project
 *     grant, or unlinking a Task reference while the Report is deleted does
 *     NOT get brought back on restore; the revoked caller stays excluded from
 *     both `readers` and real `GET /reports/:id` afterwards.
 *  4. Audit & feed: `audit_events` records `report.restore` with attributed
 *     actor and reader IDs, and `feed_events` records `report.updated`
 *     (`payload.restored = true`).
 *
 * Connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: deletedReportRestoreLive requires a disposable PostgreSQL.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The deleted Report restore drill refuses a non-disposable database target');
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
  RELAYHALL_REPORTS_PROJECT_ACCESS: 'on',
});

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const RUN = `dr-restore-${crypto.randomUUID().slice(0, 8)}`;
let seq = 0;
const tag = () => `${RUN}-${++seq}`;

const SYSTEM_ACTOR = { handle: 'deleted-report-restore-suite', authMethod: 'system' as const };
const CONNECTOR_SCOPES = ['reports:read', 'reports:write', 'projects:read', 'tasks:read', 'tasks:write'];
const NEVER_EXISTED = '0f610b7d-64e1-3750-0000-000000000001';

interface Caller {
  label: string;
  principalId: string;
  token?: string;
  headers: Record<string, string>;
}

let server: http.Server;
let origin = '';
let adminAccount: Caller;
let adminConnector: Caller;

async function call(who: Caller, routePath: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = { ...who.headers };
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Idempotency-Key'] = `restore-${crypto.randomUUID()}`;
  }
  const response = await fetch(`${origin}${routePath}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: response.status, body: await response.text() };
}

async function mcp(token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = JSON.parse(await response.text());
  return {
    text: String(body?.result?.content?.[0]?.text ?? JSON.stringify(body?.error ?? body)),
    isError: Boolean(body?.result?.isError) || Boolean(body?.error),
  };
}

function cli(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: token, HOME: '/tmp' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

async function createAccount(role: string): Promise<string> {
  const handle = `restore-acct-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  );
  return String(res.rows[0].id);
}

async function sessionCaller(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorCaller(
  label: string,
  accountId: string,
  opts: {
    scopes?: string[];
    ownExpression?: Record<string, unknown>;
  } = {},
): Promise<Caller> {
  const handle = `restore-conn-${tag()}`;
  const ownExpr = opts.ownExpression ?? { scopes: 'parent', objects: 'parent' };
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'deleted report restore test connector', $3::jsonb) RETURNING id`,
    [handle, accountId, JSON.stringify(ownExpr)],
  )).rows[0].id);
  const scopes = opts.scopes ?? CONNECTOR_SCOPES;
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  const caller = { label, principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
  const brief = await mcp(issued.fullKey, 'relayhall_brief_compile', { session: true });
  expect(brief.isError).toBe(false);
  return caller;
}

async function addGrant(granteeId: string, resourceType: string, resourceId: string, verb: string): Promise<string> {
  const res = await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
     VALUES ('principal', $1, $2, $3, $4) RETURNING id`,
    [granteeId, resourceType, resourceId, verb],
  );
  return String(res.rows[0].id);
}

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

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  const adminId = await createAccount('admin');
  adminAccount = await sessionCaller('admin account', adminId);
  adminConnector = await connectorCaller('admin connector', adminId);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('E1375: restore a soft-deleted Report', () => {
  it('enforces owner/admin-only restore across REST/MCP/CLI, matches post-restore real readers, audits, and does not revive access removed while deleted', async () => {
    const authorId = await createAccount('user');
    const accountOwnerId = await createAccount('user');
    const projectOwnerId = await createAccount('user');
    const keptGrantId = await createAccount('user');
    const revokedGrantId = await createAccount('user');
    const writeGrantId = await createAccount('user');
    const projReaderId = await createAccount('user');
    const removedProjReaderId = await createAccount('user');
    const shepherdId = await createAccount('user');
    const unlinkedShepherdId = await createAccount('user');
    const assigneeId = await createAccount('user');
    const strangerId = await createAccount('user');

    const author = await sessionCaller('author', authorId);
    const authorReadOnlyConn = await connectorCaller('author read-only own()', authorId, {
      ownExpression: {
        scopes: 'parent',
        objects: [{ resourceType: 'report', selectorForm: 'all-of-type', selectorIds: [], verbs: ['read'] }],
      },
    });
    const authorReadOnlyScopeConn = await connectorCaller('author reports:read scope', authorId, {
      scopes: ['reports:read'],
    });
    const accountOwner = await sessionCaller('accountOwner', accountOwnerId);
    const accountOwnerConn = await connectorCaller('accountOwner connector', accountOwnerId);
    const projectOwner = await sessionCaller('projectOwner', projectOwnerId);
    const keptGrantReader = await sessionCaller('keptGrantReader', keptGrantId);
    const keptGrantConn = await connectorCaller('keptGrantReader connector', keptGrantId);
    const keptGrantTasksOnlyConn = await connectorCaller('keptGrantReader tasks-only connector', keptGrantId, {
      scopes: ['tasks:read'],
    });
    const revokedGrantReader = await sessionCaller('revokedGrantReader', revokedGrantId);
    const writeGrantHolder = await sessionCaller('writeGrantHolder', writeGrantId);
    const projReader = await sessionCaller('projReader', projReaderId);
    const removedProjReader = await sessionCaller('removedProjReader', removedProjReaderId);
    const shepherd = await sessionCaller('shepherd', shepherdId);
    const unlinkedShepherd = await sessionCaller('unlinkedShepherd', unlinkedShepherdId);
    const assignee = await sessionCaller('assignee', assigneeId);
    const stranger = await sessionCaller('stranger', strangerId);

    const projectId = String((await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', 'private', $2) RETURNING id`,
      [`restore-proj-${tag()}`, projectOwnerId],
    )).rows[0].id);

    const taskId = String((await pool.query(
      `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id, owner_principal_id,
                          shepherd_principal_id, verifier_principal_id, account_owner_principal_id)
       VALUES ($1, 'restore task', 'todo', 'private', $2, $3, $4, $5, $6, $3) RETURNING id`,
      [`restore-task-${tag()}`, projectId, authorId, assigneeId, shepherdId, adminAccount.principalId],
    )).rows[0].id);

    const unlinkedTaskId = String((await pool.query(
      `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id, owner_principal_id,
                          shepherd_principal_id, verifier_principal_id, account_owner_principal_id)
       VALUES ($1, 'unlinked task', 'todo', 'private', $2, $3, $3, $4, $5, $3) RETURNING id`,
      [`restore-unlink-task-${tag()}`, projectId, authorId, unlinkedShepherdId, adminAccount.principalId],
    )).rows[0].id);

    const reportId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO reports (id, title, content, summary, project_id, task_ids, author, author_actor_id,
                            author_principal_id, account_owner_principal_id, origin, source_task_id, visibility, tags)
       VALUES ($1, $2, 'restorable body', 'restorable summary', $3, ARRAY[$4,$5]::uuid[], 'author', $6::text,
               $6::uuid, $7::uuid, 'task-report', $4::uuid, 'private', ARRAY[$8]::text[])`,
      [reportId, `restore report ${RUN}`, projectId, taskId, unlinkedTaskId, authorId, accountOwnerId, RUN],
    );
    await pool.query(
      `INSERT INTO task_references (task_id, kind, target_id, label, created_by_principal_id)
       VALUES ($1, 'report', $3, 'restore evidence', $4), ($2, 'report', $3, 'restore link', $4)`,
      [taskId, unlinkedTaskId, reportId, authorId],
    );

    const keptGrantRowId = await addGrant(keptGrantId, 'report', reportId, 'read');
    const revokedGrantRowId = await addGrant(revokedGrantId, 'report', reportId, 'read');
    await addGrant(writeGrantId, 'report', reportId, 'write');
    await addGrant(projReaderId, 'project', projectId, 'read');
    const removedProjGrantRowId = await addGrant(removedProjReaderId, 'project', projectId, 'read');
    expect(keptGrantRowId).toBeTruthy();

    // Before delete: all non-owners with arms can read; write-grant holder cannot restore live Report (403);
    // owner calling restore on a live Report gets 409 REPORT_NOT_DELETED.
    for (const c of [keptGrantReader, revokedGrantReader, writeGrantHolder, projReader, removedProjReader, shepherd, unlinkedShepherd, assignee, projectOwner]) {
      expect((await call(c, `/reports/${reportId}`)).status).toBe(200);
    }
    const liveNonOwnerRestore = await call(writeGrantHolder, `/reports/${reportId}/restore`, { method: 'POST', body: {} });
    expect(liveNonOwnerRestore.status).toBe(403);
    expect(JSON.parse(liveNonOwnerRestore.body).code).toBe('REPORT_RESTORE_FORBIDDEN');
    expect((await call(projectOwner, `/reports/${reportId}/restore`, { method: 'POST', body: {} })).status).toBe(403);
    const liveOwnerRestore = await call(author, `/reports/${reportId}/restore`, { method: 'POST', body: {} });
    expect(liveOwnerRestore.status).toBe(409);
    expect(JSON.parse(liveOwnerRestore.body).code).toBe('REPORT_NOT_DELETED');

    // Soft-delete the Report.
    const delRes = await call(adminAccount, `/reports/${reportId}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);

    // Non-owners & read-only Connector cannot restore while deleted (concealed 404 identical to NEVER_EXISTED).
    const neverBody = (await call(keptGrantReader, `/reports/${NEVER_EXISTED}/restore`, { method: 'POST', body: {} }));
    for (const nonOwner of [keptGrantReader, revokedGrantReader, writeGrantHolder, projectOwner, projReader, shepherd, assignee, stranger]) {
      const res = await call(nonOwner, `/reports/${reportId}/restore`, { method: 'POST', body: {} });
      expect({ who: nonOwner.label, status: res.status, body: res.body }).toEqual({
        who: nonOwner.label,
        status: neverBody.status,
        body: neverBody.body,
      });
    }
    // MCP non-owner restore fails concealed too.
    const neverMcp = await mcp(keptGrantConn.token!, 'relayhall_report_restore', { reportId: NEVER_EXISTED });
    const deniedMcp = await mcp(keptGrantConn.token!, 'relayhall_report_restore', { reportId });
    expect(deniedMcp).toEqual(neverMcp);

    // Owner's Connector with read-only own() write-cap fails; reports:read-only scope fails 403.
    const roOwnAttempt = await call(authorReadOnlyConn, `/reports/${reportId}/restore`, { method: 'POST', body: {} });
    expect(roOwnAttempt.status).toBe(403);
    expect(JSON.parse(roOwnAttempt.body).code).toBe('REPORT_RESTORE_FORBIDDEN');
    const roScopeAttempt = await call(authorReadOnlyScopeConn, `/reports/${reportId}/restore`, { method: 'POST', body: {} });
    expect(roScopeAttempt.status).toBe(403);

    // While deleted, remove/revoke access for revokedGrantReader, removedProjReader, and unlinkedShepherd.
    await pool.query('DELETE FROM grants WHERE id = ANY($1::uuid[])', [[revokedGrantRowId, removedProjGrantRowId]]);
    await pool.query('UPDATE reports SET task_ids = ARRAY[$1]::uuid[] WHERE id = $2::uuid', [taskId, reportId]);
    await pool.query(
      `DELETE FROM task_references WHERE task_id = $1::uuid AND kind = 'report' AND target_id = $2::uuid`,
      [unlinkedTaskId, reportId],
    );

    // Account owner's Connector restores over MCP (detailed envelope).
    const restoreMcp = await mcp(accountOwnerConn.token!, 'relayhall_report_restore', {
      reportId,
      response_format: 'detailed',
    });
    expect(restoreMcp.isError).toBe(false);
    const restored = JSON.parse(restoreMcp.text);
    expect(restored.success).toBe(true);
    expect(restored.report.id).toBe(reportId);
    expect(restored.report.deleted_at).toBeNull();

    // Retry immediately: 409 REPORT_NOT_DELETED.
    const retryRes = await call(accountOwner, `/reports/${reportId}/restore`, { method: 'POST', body: {} });
    expect(retryRes.status).toBe(409);
    expect(JSON.parse(retryRes.body).code).toBe('REPORT_NOT_DELETED');

    // Audit row & feed event written atomically.
    const auditRows = (await pool.query(
      `SELECT actor_principal_id::text AS actor_id, actor_handle, outcome, metadata
         FROM audit_events
        WHERE action = 'report.restore' AND resource_type = 'report' AND resource_id = $1`,
      [reportId],
    )).rows;
    expect(auditRows.length).toBe(1);
    expect(auditRows[0].actor_id).toBe(accountOwnerConn.principalId);
    expect(auditRows[0].outcome).toBe('success');

    const feedRows = (await pool.query(
      `SELECT name, payload FROM feed_events WHERE object_type = 'report' AND object_id = $1::uuid ORDER BY cursor DESC LIMIT 1`,
      [reportId],
    )).rows;
    expect(feedRows[0].name).toBe('report.updated');
    expect(feedRows[0].payload?.restored).toBe(true);

    // Verify `readers` matches REAL GET /reports/:id afterwards for every principal we created + never revives removed access!
    const readers: Array<{ principalId: string; kind?: string; handle?: string; role?: string | null; retainedAccessWhileDeleted: boolean }> = restored.readers;
    const readerIds = new Set(readers.map((r) => r.principalId));
    expect(restored.readAccess.totalCount).toBe(readers.length);
    expect(restored.readAccess.regainedCount).toBe(readers.filter((r) => !r.retainedAccessWhileDeleted).length);

    const expectedReaders: Array<[Caller, boolean]> = [
      [adminAccount, true],
      [adminConnector, true],
      [author, true],
      [authorReadOnlyConn, true],
      [authorReadOnlyScopeConn, true],
      [accountOwner, true],
      [accountOwnerConn, true],
      [keptGrantReader, false],
      [keptGrantConn, false],
      [writeGrantHolder, false],
      [projectOwner, false],
      [projReader, false],
      [shepherd, false],
      [assignee, false],
    ];
    for (const [who, retained] of expectedReaders) {
      expect(readerIds.has(who.principalId)).toBe(true);
      const entry = readers.find((r) => r.principalId === who.principalId)!;
      expect(entry.retainedAccessWhileDeleted).toBe(retained);
      expect((await call(who, `/reports/${reportId}`)).status).toBe(200);
    }

    const expectedNonReaders: Caller[] = [
      revokedGrantReader,
      removedProjReader,
      unlinkedShepherd,
      stranger,
      keptGrantTasksOnlyConn, // lacks reports:read scope
    ];
    for (const who of expectedNonReaders) {
      expect(readerIds.has(who.principalId)).toBe(false);
      const res = await call(who, `/reports/${reportId}`);
      expect([403, 404]).toContain(res.status);
    }

    // Re-check every single principal listed in `readers`: for every world principal in `expectedReaders` -> already 200;
    // any pre-existing principal in a shared live DB is either an administrator/orchestrator chain (retains deleted read)
    // or a pre-existing active wildcard report:read grantee (hidden while deleted -> retainedAccessWhileDeleted === false).
    const { resolveActorRole } = require('../utils/taskAutomationRole');
    const { ADMINISTRATOR_ROLES } = require('../utils/administratorSession');
    const { delegationService } = require('../services/DelegationService');
    const { scopesForRole } = require('../utils/identityScopes');
    const { ROOT_SCOPE } = require('../utils/scopeMap');
    for (const r of readers) {
      const isKnown = expectedReaders.some(([w]) => w.principalId === r.principalId);
      if (!isKnown) {
        const chain = await delegationService.resolveChain(r.principalId);
        const rootLink = chain.links[chain.links.length - 1];
        const selfRole = resolveActorRole({
          handle: r.handle ?? '',
          principalRole: r.role ?? null,
          sessionRole: null,
        });
        const rootRole = rootLink
          ? resolveActorRole({
              handle: rootLink.handle ?? '',
              principalRole: rootLink.role ?? null,
              sessionRole: null,
            })
          : selfRole;
        const isAdminChain =
          ADMINISTRATOR_ROLES.includes(selfRole) ||
          ADMINISTRATOR_ROLES.includes(rootRole) ||
          scopesForRole(selfRole).includes(ROOT_SCOPE) ||
          scopesForRole(rootRole).includes(ROOT_SCOPE);
        if (isAdminChain) {
          expect(r.retainedAccessWhileDeleted).toBe(true);
        } else {
          const candidateIds = Array.from(
            new Set([r.principalId, ...chain.links.map((l: any) => String(l.principalId))]),
          );
          const wildcard = await pool.query(
            `SELECT 1 FROM grants
              WHERE resource_type = 'report'
                AND resource_id IS NULL
                AND verb = 'read'
                AND (expires_at IS NULL OR expires_at > NOW())
                AND (
                  (grantee_type = 'principal' AND grantee_id = ANY($1::uuid[]))
                  OR (grantee_type = 'group' AND grantee_id IN (
                    SELECT group_id FROM group_members WHERE account_principal_id = ANY($1::uuid[])
                  ))
                )
              LIMIT 1`,
            [candidateIds],
          );
          expect(wildcard.rows.length).toBeGreaterThan(0);
          expect(r.retainedAccessWhileDeleted).toBe(false);
        }
      }
    }

    // Soft-delete again, then test CLI restore by 8-char prefix!
    expect((await call(adminAccount, `/reports/${reportId}`, { method: 'DELETE' })).status).toBe(200);
    const cliRes = await cli(adminConnector.token!, ['report', 'restore', reportId.slice(0, 8), '--json']);
    expect(cliRes.code).toBe(0);
    const cliParsed = JSON.parse(cliRes.stdout);
    expect(cliParsed.success).toBe(true);
    expect(cliParsed.report.id).toBe(reportId);
    expect(cliParsed.readers.map((r: any) => r.principalId)).toEqual(readers.map((r) => r.principalId));
  }, 60000);

  it('E1252: unprojected private Report (NULL account_owner) authored by Connector or revoked Agent is restorable by its Account and admin, never non-owners', async () => {
    const connAcctId = await createAccount('user');
    const agentAcctId = await createAccount('user');
    const otherAcctId = await createAccount('user');

    const connAcct = await sessionCaller('conn owner Account', connAcctId);
    const connMain = await connectorCaller('conn owner Main', connAcctId);
    const authorConn = await connectorCaller('authoring Connector', connAcctId);

    const agentAcct = await sessionCaller('agent owner Account', agentAcctId);
    const agentMain = await connectorCaller('agent owner Main', agentAcctId);
    const other = await sessionCaller('other reader', otherAcctId);

    // Connector-authored unprojected private Report
    const rConnId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO reports (id, title, content, summary, author, author_actor_id, author_principal_id,
                            account_owner_principal_id, origin, visibility, tags)
       VALUES ($1, $2, 'e1252 conn body', 's', 'conn', $3::text, $3::uuid, NULL, 'api', 'private', ARRAY[$4]::text[])`,
      [rConnId, `e1252 conn ${RUN}`, authorConn.principalId, RUN],
    );
    await addGrant(otherAcctId, 'report', rConnId, 'read');
    expect((await call(adminAccount, `/reports/${rConnId}`, { method: 'DELETE' })).status).toBe(200);

    // Non-owner reader concealed 404
    expect((await call(other, `/reports/${rConnId}/restore`, { method: 'POST', body: {} })).status).toBe(404);
    // Authoring Account's session & sibling Main Connector both restore
    const strangerAcctId = await createAccount('user');
    const stranger = await sessionCaller('stranger E1252', strangerAcctId);
    const r1 = await call(connAcct, `/reports/${rConnId}/restore`, { method: 'POST', body: {} });
    expect(r1.status).toBe(200);
    const p1 = JSON.parse(r1.body);
    expect(p1.report.visibility).toBe('private');
    expect(p1.readers.some((r: any) => r.principalId === otherAcctId && !r.retainedAccessWhileDeleted)).toBe(true);
    expect(p1.readers.some((r: any) => r.principalId === strangerAcctId)).toBe(false);
    expect((await call(other, `/reports/${rConnId}`)).status).toBe(200);
    expect((await call(stranger, `/reports/${rConnId}`)).status).toBe(404);

    expect((await call(adminAccount, `/reports/${rConnId}`, { method: 'DELETE' })).status).toBe(200);
    expect((await call(connMain, `/reports/${rConnId}/restore`, { method: 'POST', body: {} })).status).toBe(200);

    // Terminated Agent-authored unprojected private Report (Agent under Connector under agentAcctId)
    const parentConn = await connectorCaller('agent parent Connector', agentAcctId);
    const projId = String((await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', 'private', $2) RETURNING id`,
      [`e1252-agent-proj-${tag()}`, agentAcctId],
    )).rows[0].id);
    const taskId = String((await pool.query(
      `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id, owner_principal_id, account_owner_principal_id)
       VALUES ($1, 'e1252', 'todo', 'private', $2, $3, $3, $3) RETURNING id`,
      [`e1252-task-${tag()}`, projId, agentAcctId],
    )).rows[0].id);
    const agentId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, own_expression)
       VALUES ('agent', $1, $1, 'active', 'user', $2, $3, $4::jsonb) RETURNING id`,
      [`restore-agent-${tag()}`, parentConn.principalId, taskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id);

    const rAgentId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO reports (id, title, content, summary, author, author_actor_id, author_principal_id,
                            account_owner_principal_id, origin, visibility, tags)
       VALUES ($1, $2, 'e1252 agent body', 's', 'agent', $3::text, $3::uuid, NULL, 'api', 'private', ARRAY[$4]::text[])`,
      [rAgentId, `e1252 agent ${RUN}`, agentId, RUN],
    );
    expect((await call(adminAccount, `/reports/${rAgentId}`, { method: 'DELETE' })).status).toBe(200);
    // Terminate the Agent after deletion; Account & Main Connector still restore!
    await pool.query(`UPDATE principals SET status = 'terminated', terminated_at = NOW() WHERE id = $1`, [agentId]);

    expect((await call(other, `/reports/${rAgentId}/restore`, { method: 'POST', body: {} })).status).toBe(404);
    const r2 = await call(agentAcct, `/reports/${rAgentId}/restore`, { method: 'POST', body: {} });
    expect(r2.status).toBe(200);
    expect((await call(adminAccount, `/reports/${rAgentId}`, { method: 'DELETE' })).status).toBe(200);
    expect((await call(agentMain, `/reports/${rAgentId}/restore`, { method: 'POST', body: {} })).status).toBe(200);
  }, 60000);
});
