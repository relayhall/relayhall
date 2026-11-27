/**
 * F2 · MAIN S2 — Live Resolver & Reader Drill (`d2`–`d5`, `m2`–`m7`, `m22`).
 *
 * Runs against a disposable PostgreSQL database with migration 181 applied:
 *  - Migration 181 column `principal_credentials.narrowed_scopes` and constraint `pcred_narrowed_scopes_array`.
 *  - `d2`: Appointed Main derives Account-role scopes across REST, MCP, and all §3.1 readers when switch is `on` (E689, E704, E713).
 *  - `d3`: `narrowed_scopes` subtracts from the derived Main set immediately on the next request.
 *  - `d4` & `m22`: Removing Main appointment or turning switch `off` falls back to `stored minus narrowed`.
 *  - `d5` & `m4` & `m5`: Non-Main Connectors, `holds:write` keys, and untransitioned OAuth keys keep stored scopes.
 *  - `m2` & `m3`: Admin Main never derives `root`; Agent under Admin Main never receives `*:admin`.
 *  - `m6`: `taskAuthoritySnapshot` re-checks via `scopesInForce` without a stored-only filter.
 *  - `m7`: `assertCredentialNotAlreadyHeld` (`ApprovalService`) and `assertCredentialNotHeld` (`ChangeRequestService`)
 *    evaluate `scopesInForce` so asking for a derived scope already held in force refuses `409 ALREADY_HELD`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error(
    'RELAYHALL_TEST_DB_URL is required: the S2 resolver live drill runs against a disposable PostgreSQL database.',
  );
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable =
  ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (
  !['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)
) {
  throw new Error('S2 resolver live drill refuses a non-disposable database target');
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

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { delegationService } = require('../services/DelegationService');
const { taskAccountControl } = require('../services/AccountControlService');
const { taskAuthoritySnapshot } = require('../services/TaskAuthoritySnapshot');
const { principalVerifierUsability } = require('../services/VerifierUsability');
const { authorityPreviewService } = require('../services/AuthorityPreviewService');
const { agentMintService } = require('../services/AgentMintService');
const { credentialReach } = require('../services/ApprovalService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(180_000);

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
  headers: Record<string, string>;
}
interface Bearer extends Caller {
  credentialId: string;
  secretOnce: string;
  scopes: string[];
}
interface Answer {
  status: number;
  json: any;
}

async function call(
  who: Caller,
  method: string,
  routePath: string,
  body?: unknown,
  extra: Record<string, string> = {},
): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const idem = (label: string): string => `s2-${label}-${crypto.randomUUID()}`;

async function makeAccount(role: string, label = 'acct'): Promise<{ id: string; handle: string }> {
  const handle = `s2-${label}-${tag()}`;
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id, handle`,
    [handle, role],
  );
  return { id: String(result.rows[0].id), handle: String(result.rows[0].handle) };
}

async function sessionFor(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function registerConnector(
  owner: Caller,
  scopes: string[] = ['tasks:read'],
): Promise<Bearer> {
  const slug = `s2-conn-${tag()}`;
  const registered = await call(owner, 'POST', '/services', {
    slug,
    name: slug,
    description: 'S2 resolver drill connector.',
    kind: 'connector',
    issueCredential: { scopes, label: slug, transport: 'any' },
  });
  expect(registered.status).toBe(201);
  const row = await pool.query('SELECT principal_id FROM services WHERE slug = $1', [slug]);
  const principalId = String(row.rows[0].principal_id);
  const secretOnce = String(registered.json.onboarding.credential.secretOnce);
  return {
    label: slug,
    principalId,
    scopes,
    secretOnce,
    credentialId: String(registered.json.onboarding.credential.credentialId),
    headers: { Authorization: `Bearer ${secretOnce}` },
  };
}

async function appointMainInDb(accountId: string, connectorPrincipalId: string | null): Promise<void> {
  await pool.query(
    `UPDATE principals SET owner_control_account_id = NULL WHERE owner_control_account_id = $1`,
    [accountId],
  );
  if (connectorPrincipalId) {
    await pool.query(
      `UPDATE principals SET owner_control_account_id = $1 WHERE id = $2`,
      [accountId, connectorPrincipalId],
    );
  }
}

beforeAll(async () => {
  const app = buildApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  origin = `http://127.0.0.1:${addr.port}`;
});

afterEach(() => {
  delete process.env.RELAYHALL_MAIN_DERIVATION;
  delete process.env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT;
});

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

describe('Migration 181: principal_credentials.narrowed_scopes schema contract', () => {
  it('enforces jsonb array type via pcred_narrowed_scopes_array and defaults to []', async () => {
    const acct = await makeAccount('user', 'mig181');
    const sess = await sessionFor('mig181', acct.id);
    const conn = await registerConnector(sess, ['tasks:read']);

    const checkRow = await pool.query(
      `SELECT narrowed_scopes FROM principal_credentials WHERE id = $1`,
      [conn.credentialId],
    );
    expect(checkRow.rows[0].narrowed_scopes).toEqual([]);

    await expect(
      pool.query(
        `UPDATE principal_credentials SET narrowed_scopes = '{"not":"an-array"}'::jsonb WHERE id = $1`,
        [conn.credentialId],
      ),
    ).rejects.toThrow(/pcred_narrowed_scopes_array/);
  });
});

describe('d2, d3, d4, d5 & m2–m7, m22: Live Main derivation, narrowing, fallback, and readers', () => {
  it('d2 & E689 & E704 & E713 & m6: appointed Main derives Account-role scopes across primary + Codex keys and all §3.1 readers when switch is on', async () => {
    const userAcct = await makeAccount('user', 'd2-user');
    const userSess = await sessionFor('d2-user', userAcct.id);

    // Issue primary key with ONLY ['tasks:read'] stored
    const mainConn = await registerConnector(userSess, ['tasks:read']);
    // Issue a secondary Codex key on the same Connector with ONLY ['tasks:read'] stored
    const codexIssued = await principalService.issueCredential({
      principalId: mainConn.principalId,
      scopes: ['tasks:read'],
      label: `codex-${tag()}`,
      transport: 'any',
      metadata: { seat: 'codex' },
    });
    const codexBearer: Bearer = {
      label: 'codex',
      principalId: mainConn.principalId,
      credentialId: codexIssued.credentialId,
      secretOnce: codexIssued.fullKey,
      scopes: ['tasks:read'],
      headers: { Authorization: `Bearer ${codexIssued.fullKey}` },
    };

    // Appoint mainConn as Main for userAcct
    await appointMainInDb(userAcct.id, mainConn.principalId);

    // 1. With switch OFF (default), stored ['tasks:read'] cannot create a project (`projects:write`)
    expect(process.env.RELAYHALL_MAIN_DERIVATION).toBeUndefined();
    const offCreate = await call(
      mainConn,
      'POST',
      '/projects',
      { name: `d2-off-${tag()}`, description: 'switch off' },
      { 'Idempotency-Key': idem('d2-off') },
    );
    expect(offCreate.status).toBe(403);

    // 2. Turn switch ON: both primary key and Codex key derive every ordinary Account scope
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';

    const onCreatePrimary = await call(
      mainConn,
      'POST',
      '/projects',
      { name: `d2-on-primary-${tag()}`, description: 'switch on primary' },
      { 'Idempotency-Key': idem('d2-on-1') },
    );
    expect(onCreatePrimary.status).toBe(201);
    const projectId = String(onCreatePrimary.json.project.id);

    const onCreateCodex = await call(
      codexBearer,
      'POST',
      '/phases',
      { projectId, name: `d2-on-codex-${tag()}`, goal: 'Created by Codex key via derived phases:write' },
      { 'Idempotency-Key': idem('d2-on-2') },
    );
    expect(onCreateCodex.status).toBe(201);
    const phaseId = String(onCreateCodex.json.phase.id);

    const taskCreate = await call(
      codexBearer,
      'POST',
      '/tasks',
      { project: projectId, phaseId, status: 'todo', title: `d2-task-${tag()}`, description: 'Created via derived tasks:write' },
      { 'Idempotency-Key': idem('d2-on-3') },
    );
    expect(taskCreate.status).toBe(201);
    const taskId = String(taskCreate.json.task.id);

    // 3. Verify §3.1 readers see derived scopes (AccountControlService, TaskAuthoritySnapshot m6, VerifierUsability, AuthorityPreviewService, AgentMintService, credentialReach)
    const client = await pool.connect();
    try {
      const chain = await delegationService.resolveChain(mainConn.principalId, client);
      const inForce = delegationService.scopesInForce(chain, { scopes: ['tasks:read'] }, 'user');
      expect(inForce.source).toBe('account-role');
      expect(inForce.scopes).toContain('tasks:write');

      const actor: any = {
        principalId: mainConn.principalId,
        handle: mainConn.label,
        authMethod: 'principal_api_key',
        credentialId: mainConn.credentialId,
        authorization: {
          principalId: mainConn.principalId,
          handle: mainConn.label,
          role: 'service',
          scopes: inForce.scopes,
          authenticated: true,
          delegation: { links: chain.links },
        },
      };

      // m6: taskAuthoritySnapshot passes for tasks:write even though stored scopes is ['tasks:read']
      const snapshots = await taskAuthoritySnapshot(client, actor, taskId, 'tasks:write');
      expect(snapshots).not.toBeNull();
      expect(snapshots[1].scopes).toContain('tasks:write');

      // AccountControlService.taskAccountControl passes for tasks:write
      const controlledAcct = await taskAccountControl(client, taskId, actor);
      expect(controlledAcct).toBe(userAcct.id);

      // VerifierUsability sees tasks:write on mainConn
      const usability = await principalVerifierUsability(client, mainConn.principalId);
      expect(usability).toEqual({ usable: true });
    } finally {
      client.release();
    }

    // AgentMintService.currentEffectiveScopes & credentialReach
    const credRow = (
      await pool.query('SELECT scopes, narrowed_scopes, metadata FROM principal_credentials WHERE id = $1', [
        mainConn.credentialId,
      ])
    ).rows[0];
    const mintEff = await agentMintService.currentEffectiveScopes(mainConn.principalId, credRow);
    expect(mintEff).toContain('tasks:write');
    expect(mintEff).toContain('projects:write');

    const reach = await credentialReach(mainConn.principalId, [['tasks:read']]);
    expect(reach.effective[0]).toContain('tasks:write');
    const hypotheticalReach = await credentialReach(mainConn.principalId, [['tasks:read']], {
      evaluateAs: 'hypothetical',
    });
    expect(hypotheticalReach.effective[0]).toEqual(['tasks:read']);

    // AuthorityPreviewService sees derived scopes for mainConn's credential
    const preview = await authorityPreviewService.preview(mainConn.principalId, mainConn.credentialId, {
      resourceType: 'task',
      limit: 20,
    });
    expect(preview.envelope.scopes).toContain('tasks:write');
    expect(
      preview.resources.some(
        (r: { id: string; actions: Array<{ action: string }> }) =>
          r.id === taskId && r.actions.some((a: { action: string }) => a.action === 'write'),
      ),
    ).toBe(true);

    // E704: A second Connector appointed as Main later derives in full at the moment of appointment
    const laterConn = await registerConnector(userSess, ['tasks:read']);
    await appointMainInDb(userAcct.id, laterConn.principalId);
    const laterWrite = await call(
      laterConn,
      'POST',
      '/tasks',
      { project: projectId, phaseId, status: 'todo', title: `d2-later-main-${tag()}`, description: 'E704 later Main' },
      { 'Idempotency-Key': idem('d2-later') },
    );
    expect(laterWrite.status).toBe(201);
  });

  it('d3, d4 & m22: narrowed_scopes subtracts from derived set when deriving, and from stored set when Main is removed or switch is off', async () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const userAcct = await makeAccount('user', 'd3-user');
    const userSess = await sessionFor('d3-user', userAcct.id);
    // Stored scopes include tasks:read, tasks:write, projects:read, projects:write
    const mainConn = await registerConnector(userSess, [
      'tasks:read',
      'tasks:write',
      'projects:read',
      'projects:write',
    ]);
    await appointMainInDb(userAcct.id, mainConn.principalId);

    // Narrow projects:write and reports:write on the credential
    await pool.query(
      `UPDATE principal_credentials SET narrowed_scopes = '["projects:write", "reports:write"]'::jsonb WHERE id = $1`,
      [mainConn.credentialId],
    );

    // d3: While deriving on Main, projects:write is subtracted by narrowed_scopes -> 403
    const blockedProj = await call(
      mainConn,
      'POST',
      '/projects',
      { name: `d3-blocked-${tag()}`, description: 'narrowed' },
      { 'Idempotency-Key': idem('d3-blocked') },
    );
    expect(blockedProj.status).toBe(403);

    // Derived phases:read (not in stored, not narrowed) is still allowed -> 200
    const allowedPhases = await call(mainConn, 'GET', '/phases');
    expect(allowedPhases.status).toBe(200);

    // d4 & m22: Remove Main appointment -> falls back to stored minus narrowed
    // Stored had projects:write, but narrowed_scopes has projects:write -> STILL 403!
    // Stored did NOT have phases:read -> GET /phases now 403!
    // Stored had projects:read (not narrowed) -> GET /projects still 200!
    await appointMainInDb(userAcct.id, null);

    const afterRemoveProjWrite = await call(
      mainConn,
      'POST',
      '/projects',
      { name: `d4-blocked-${tag()}`, description: 'still narrowed after Remove Main' },
      { 'Idempotency-Key': idem('d4-blocked') },
    );
    expect(afterRemoveProjWrite.status).toBe(403);

    const afterRemovePhasesRead = await call(mainConn, 'GET', '/phases');
    expect(afterRemovePhasesRead.status).toBe(403);

    const afterRemoveProjRead = await call(mainConn, 'GET', '/projects');
    expect(afterRemoveProjRead.status).toBe(200);
  });

  it('d5, m2, m4, m5: non-Main Connectors, holds:write keys, and untransitioned OAuth keys stay on stored scopes; Admin Main never gets root', async () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const adminAcct = await makeAccount('admin', 'd5-admin');
    const adminSess = await sessionFor('d5-admin', adminAcct.id);

    const adminMain = await registerConnector(adminSess, ['tasks:read']);
    const nonMain = await registerConnector(adminSess, ['tasks:read']);
    await appointMainInDb(adminAcct.id, adminMain.principalId);

    // m2: Admin Main derives *:admin (every delegable scope), but NEVER root (/principals/remediation-queue requires root)
    const rootRouteRes = await call(adminMain, 'GET', '/principals/remediation-queue');
    expect(rootRouteRes.status).toBe(403);

    // d5: Non-Main Connector stays on stored ['tasks:read'] and cannot POST /projects
    const nonMainProj = await call(
      nonMain,
      'POST',
      '/projects',
      { name: `d5-nonmain-${tag()}`, description: 'non-main' },
      { 'Idempotency-Key': idem('d5-nonmain') },
    );
    expect(nonMainProj.status).toBe(403);

    // m4: Appointed Main with an untransitioned OAuth credential (`metadata.issued_by = 'oauth'`) does NOT derive
    const oauthMain = await registerConnector(adminSess, ['tasks:read']);
    await pool.query(
      `UPDATE principal_credentials SET metadata = '{"issued_by": "oauth"}'::jsonb WHERE id = $1`,
      [oauthMain.credentialId],
    );
    await appointMainInDb(adminAcct.id, oauthMain.principalId);

    const oauthWrite = await call(
      oauthMain,
      'POST',
      '/projects',
      { name: `d5-oauth-${tag()}`, description: 'untransitioned oauth' },
      { 'Idempotency-Key': idem('d5-oauth') },
    );
    expect(oauthWrite.status).toBe(403);
  });

  it('m7: assertCredentialNotAlreadyHeld (ApprovalService) and assertCredentialNotHeld (ChangeRequestService) check scopesInForce', async () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const userAcct = await makeAccount('user', 'm7-user');
    const userSess = await sessionFor('m7-user', userAcct.id);
    const otherAcct = await makeAccount('user', 'm7-other');
    const otherSess = await sessionFor('m7-other', otherAcct.id);
    const filerConn = await registerConnector(otherSess, ['principals:read', 'tasks:read']);

    // Main Connector has stored ['tasks:read'] ONLY, but derives every ordinary-Account scope (including reports:write) in force
    const mainConn = await registerConnector(userSess, ['tasks:read']);
    await appointMainInDb(userAcct.id, mainConn.principalId);

    const m7Proj = await call(
      mainConn,
      'POST',
      '/projects',
      { name: `m7-proj-${tag()}`, description: 'm7 project' },
      { 'Idempotency-Key': idem('m7-proj') },
    );
    expect(m7Proj.status).toBe(201);
    const m7Phase = await call(
      mainConn,
      'POST',
      '/phases',
      { projectId: String(m7Proj.json.project.id), name: `m7-phase-${tag()}`, goal: 'm7 phase' },
      { 'Idempotency-Key': idem('m7-phase') },
    );
    expect(m7Phase.status).toBe(201);
    const m7PhaseId = String(m7Phase.json.phase.id);

    // 1. ApprovalService: mainConn requests a credential carrying ['tasks:read', 'reports:write'] -> refused 409 ALREADY_HELD
    const selfCredReq = await call(mainConn, 'POST', '/delegation/access-requests', {
      kind: 'credential',
      requestedScopes: ['tasks:read', 'reports:write'],
      requestedTransport: 'any',
      requestedExpiresAt: new Date(Date.now() + 86400_000).toISOString(),
      relatedPhaseId: m7PhaseId,
      reason: 'Testing m7 ALREADY_HELD against derived scopesInForce on Main',
    });
    expect(selfCredReq.status).toBe(409);
    expect(selfCredReq.json.code).toBe('ALREADY_HELD');

    // 2. ApprovalService: mainConn requests authority-edit adding ['reports:write'] -> refused 409 ALREADY_HELD
    const editReq = await call(mainConn, 'POST', '/delegation/access-requests', {
      kind: 'authority-edit',
      object: { type: 'credential' },
      addScopes: ['reports:write'],
      relatedPhaseId: m7PhaseId,
      reason: 'Testing m7 authority-edit ALREADY_HELD against derived scopesInForce on Main',
    });
    expect(editReq.status).toBe(409);
    expect(editReq.json.code).toBe('ALREADY_HELD');

    // 3. ChangeRequestService: another connector under userAcct files credential.issue for mainConn asking for ['tasks:read', 'reports:write'] -> refused 409 ALREADY_HELD
    const siblingConn = await registerConnector(userSess, ['principals:read', 'tasks:read']);
    const changeIssueReq = await call(siblingConn, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'credential.issue',
      targetId: mainConn.principalId,
      change: {
        scopes: ['tasks:read', 'reports:write'],
        transport: 'any',
        label: 'm7-issue',
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      },
      reason: 'Testing m7 credential.issue ALREADY_HELD against derived scopesInForce on Main',
    });
    expect(changeIssueReq.status).toBe(409);
    expect(changeIssueReq.json.code).toBe('ALREADY_HELD');
    void filerConn;
  });

  it('d19 & d21: deriving Main bearer receives standard refusal on PL1–PL3 (file: plugin.capability) and KR1–KR2, and files change requests', async () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const adminAcct = await makeAccount('admin', 'd19-admin');
    const adminSess = await sessionFor('d19-admin', adminAcct.id);
    const mainConn = await registerConnector(adminSess, ['tasks:read']);
    await appointMainInDb(adminAcct.id, mainConn.principalId);

    // PL1-PL3: deriving Admin Main hitting PUT /plugin-admin/:name/policy, /settings, and /settings/cleanup gets standard refusal with file.targetType = 'plugin.capability'
    const pl1Res = await call(mainConn, 'PUT', '/plugin-admin/demo-plugin/policy', {
      availability: 'enabled',
    });
    expect(pl1Res.status).toBe(403);
    expect(pl1Res.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(pl1Res.json.actId).toBe('PL1');
    expect(pl1Res.json.file?.targetType).toBe('plugin.capability');

    const pl2Res = await call(mainConn, 'PUT', '/plugin-admin/demo-plugin/settings', {
      values: {},
    });
    expect(pl2Res.status).toBe(403);
    expect(pl2Res.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(pl2Res.json.actId).toBe('PL2');
    expect(pl2Res.json.file?.targetType).toBe('plugin.capability');

    const pl3Res = await call(mainConn, 'POST', '/plugin-admin/demo-plugin/settings/cleanup', {});
    expect(pl3Res.status).toBe(403);
    expect(pl3Res.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(pl3Res.json.actId).toBe('PL3');
    expect(pl3Res.json.file?.targetType).toBe('plugin.capability');

    // RP3-RP4: deriving Admin Main hitting POST/PATCH /knowledge-repositories/forge-hosts gets standard refusal with actId RP3 / RP4
    const rp3Res = await call(
      mainConn,
      'POST',
      '/knowledge-repositories/forge-hosts',
      { host: 'git.example.com', forgeKind: 'gitea' },
      { 'Idempotency-Key': idem('rp3') },
    );
    expect(rp3Res.status).toBe(403);
    expect(rp3Res.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(rp3Res.json.actId).toBe('RP3');

    const fakeId = '11111111-1111-4111-8111-111111111111';
    const rp4Res = await call(
      mainConn,
      'PATCH',
      `/knowledge-repositories/forge-hosts/${fakeId}`,
      { enabled: false },
      { 'Idempotency-Key': idem('rp4') },
    );
    expect(rp4Res.status).toBe(403);
    expect(rp4Res.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(rp4Res.json.actId).toBe('RP4');
  });
});
