/**
 * F2 · MAIN S3 — Live Narrowing, Revert, Rotation, E703, E705, and E697/E717 Seed Drill
 * (drills d6–d8, d15, d19; mutants m8–m11, m23–m25, m29).
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error(
    'RELAYHALL_TEST_DB_URL is required: the S3 narrowing live drill runs against a disposable PostgreSQL database.',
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
  throw new Error('S3 narrowing live drill refuses a non-disposable database target');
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
const { stepUpService } = require('../services/StepUpService');
const { authorityEditExecutor } = require('../services/AuthorityEditExecutor');
const { scopesForRole, delegableScopes } = require('../utils/identityScopes');
// The Main scope sets, derived from the scope map's own definitions (never a
// hand count, so a new mintable scope needs no edit here): an administrator
// Account's Main derives every mintable scope but root and the enrolment-only
// holds:write; an ordinary Account's Main has no *:admin scope.
const { MINTABLE_SCOPES, ROOT_SCOPE } = require('../utils/scopeMap');
const ADMIN_MAIN_DERIVED: string[] = (MINTABLE_SCOPES as string[])
  .filter((s: string) => s !== ROOT_SCOPE && s !== 'holds:write')
  .sort();
const ORDINARY_MAIN_DERIVED: string[] = ADMIN_MAIN_DERIVED.filter((s: string) => !s.endsWith(':admin'));
const { runSeedMainNarrowing } = require('../../scripts/seed-main-narrowing');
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
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const idem = (label: string): string => `s3-${label}-${crypto.randomUUID()}`;
const sorted = (arr: string[]): string[] => [...new Set(arr)].sort();

async function makeAccount(role: string, label = 'acct'): Promise<{ id: string; handle: string }> {
  const handle = `s3-${label}-${tag()}`;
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

async function mintStepUp(principalId: string, action: string, targetId: string): Promise<string> {
  const minted = await stepUpService.mint(principalId, action, targetId.toLowerCase(), 'password');
  return minted.token;
}

async function registerConnector(
  owner: Caller,
  scopes: string[] = ['tasks:read'],
  transport: 'any' | 'mcp' | 'api' = 'mcp',
): Promise<Bearer> {
  const slug = `s3-conn-${tag()}`;
  const registered = await call(owner, 'POST', '/services', {
    slug,
    name: slug,
    description: 'S3 narrowing drill connector.',
    kind: 'connector',
    issueCredential: { scopes, label: slug, transport },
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

async function appointMainViaRoute(owner: Caller, connectorPrincipalId: string): Promise<Answer> {
  const token = await mintStepUp(owner.principalId, 'principal.owner_control', connectorPrincipalId);
  return call(owner, 'POST', `/principals/${connectorPrincipalId}/owner-control`, {
    enabled: true,
    reason: 'Appointing Main connector for S3 live drill',
    stepUpToken: token,
  });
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

describe('F2 · MAIN S3 — Narrowing, Revert, Rotation, E703, E705, and E697/E717 Seed Drills', () => {
  it('d6 & m8 & m23 (E768): a mixed edit of an appointed Main key with switch off narrows the dropped scopes in narrowed_scopes (a dropped stored scope stays stored) and stores the added ones, previews holdsNow/holdsWhenDerivationOn, subtracts when switch turns on, and leaves sibling key untouched', async () => {
    const userAcct = await makeAccount('user', 'd6-user');
    const userSess = await sessionFor('d6-user', userAcct.id);
    const baseUserScopes = delegableScopes(scopesForRole('user'));
    expect(sorted(baseUserScopes)).toEqual(ORDINARY_MAIN_DERIVED);

    const mainConn = await registerConnector(userSess, ['tasks:read', 'tasks:write'], 'mcp');
    const siblingIssued = await principalService.issueCredential({
      principalId: mainConn.principalId,
      scopes: ['tasks:read', 'tasks:write'],
      label: `sibling-${tag()}`,
      transport: 'mcp',
    });
    const siblingKey: Bearer = {
      label: 'sibling-mcp',
      principalId: mainConn.principalId,
      credentialId: siblingIssued.credentialId,
      secretOnce: siblingIssued.fullKey,
      scopes: ['tasks:read', 'tasks:write'],
      headers: { Authorization: `Bearer ${siblingIssued.fullKey}` },
    };

    const appointed = await appointMainViaRoute(userSess, mainConn.principalId);
    expect(appointed.status).toBe(200);

    // Switch is OFF: drop one scope OFF the stored list ('projects:write') and one ON the stored list ('tasks:write').
    // Owner ruling E768: with the switch off the edit is measured against what the key holds (stored minus
    // narrowed = ['tasks:read', 'tasks:write']): the request ADDS every other role scope and drops tasks:write,
    // so it is a widening (step-up and lifetime) that stores the added scopes and narrows tasks:write.
    expect(process.env.RELAYHALL_MAIN_DERIVATION).toBeUndefined();
    const targetScopes = baseUserScopes.filter((s: string) => s !== 'projects:write' && s !== 'tasks:write');
    const narrowRes = await call(userSess, 'PATCH', `/credentials/${mainConn.credentialId}`, {
      scopes: targetScopes,
      lifetime: { choice: 'keep' },
      stepUpToken: await mintStepUp(userAcct.id, 'credential.edit', mainConn.credentialId),
    });
    expect(narrowRes.status).toBe(200);
    expect(narrowRes.json.edit.direction).toBe('widening');
    // Save preview (E768): holdsNow (switch off -> stored minus narrowed = targetScopes) and holdsWhenDerivationOn (targetScopes)
    expect(sorted(narrowRes.json.holdsNow)).toEqual(sorted(targetScopes));
    expect(sorted(narrowRes.json.holdsWhenDerivationOn)).toEqual(sorted(targetScopes));

    // E768: the stored list gains the added scopes; narrowed_scopes carries ['projects:write', 'tasks:write'] (m23: the
    // dropped stored scope tasks:write is narrowed, never removed from the stored list)
    const credRow = (
      await pool.query('SELECT scopes, narrowed_scopes FROM principal_credentials WHERE id = $1', [mainConn.credentialId])
    ).rows[0];
    expect(sorted(credRow.scopes)).toEqual(sorted([...targetScopes, 'tasks:write']));
    expect(sorted(credRow.narrowed_scopes)).toEqual(['projects:write', 'tasks:write']);

    // Switch ON (m8): both 'projects:write' and 'tasks:write' are absent on mainConn, while 'projects:read' is derived
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    expect((await mcpCall(mainConn, 'relayhall_brief_compile', { session: true })).json?.result?.isError).toBeFalsy();
    expect((await mcpCall(siblingKey, 'relayhall_brief_compile', { session: true })).json?.result?.isError).toBeFalsy();
    const projRead = await mcpCall(mainConn, 'relayhall_project_list', {});
    expect(projRead.json?.result?.isError).toBeFalsy();
    const projWrite = await mcpCall(mainConn, 'relayhall_project_create', {
      name: `d6-refused-${tag()}`,
      description: 'narrowed',
      idempotencyKey: idem('d6-proj'),
    });
    expect(projWrite.json?.result?.isError).toBe(true);
    expect(String(projWrite.json?.result?.content?.[0]?.text ?? '')).toMatch(/projects:write/);

    // Sibling key on the same Main connector is unaffected and can create a project
    const siblingWrite = await mcpCall(siblingKey, 'relayhall_project_create', {
      name: `d6-sibling-${tag()}`,
      description: 'sibling unaffected',
      idempotencyKey: idem('d6-sib'),
    });
    expect(siblingWrite.json?.result?.isError).toBeFalsy();
  });

  it('d7 & m10: bearer cannot lift (SESSION_ONLY); narrowed *:admin is not fileable; session step-up lifts with keep or until-task; until-task revert updates narrowed_scopes only and never rewrites scopes', async () => {
    const adminAcct = await makeAccount('admin', 'd7-admin');
    const adminSess = await sessionFor('d7-admin', adminAcct.id);
    const baseAdminScopes = delegableScopes(scopesForRole('admin'));
    expect(sorted(baseAdminScopes)).toEqual(ADMIN_MAIN_DERIVED);

    const mainConn = await registerConnector(adminSess, ['tasks:read', 'approvals:write'], 'any');
    expect((await appointMainViaRoute(adminSess, mainConn.principalId)).status).toBe(200);
    await pool.query("UPDATE principal_credentials SET narrowed_scopes = '[]'::jsonb WHERE id = $1", [mainConn.credentialId]);
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';

    // Narrow tasks:admin and projects:write on mainConn
    const narrowedSet = baseAdminScopes.filter((s: string) => s !== 'tasks:admin' && s !== 'projects:write');
    const narrowed = await call(adminSess, 'PATCH', `/credentials/${mainConn.credentialId}`, {
      scopes: narrowedSet,
    });
    expect(narrowed.status).toBe(200);

    // 1. Bearer attempting PATCH /credentials/:id gets 403 SESSION_ONLY
    const bearerPatch = await call(mainConn, 'PATCH', `/credentials/${mainConn.credentialId}`, {
      scopes: baseAdminScopes,
    });
    expect(bearerPatch.status).toBe(403);
    expect(bearerPatch.json.code).toBe('SESSION_ONLY');

    // 2. Narrowed *:admin cannot be filed by bearer on authority-edit or change credential.scopes
    const fileAdminEdit = await call(mainConn, 'POST', '/delegation/access-requests', {
      kind: 'authority-edit',
      object: { type: 'credential' },
      addScopes: ['tasks:admin'],
      reason: 'Attempting to file for narrowed tasks:admin scope on Main credential.',
    });
    expect(fileAdminEdit.status).toBe(422);
    expect(fileAdminEdit.json.code).toBe('ADMIN_SCOPE_NOT_ADMISSIBLE');

    const fileAdminChange = await call(mainConn, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'credential.scopes',
      targetId: mainConn.credentialId,
      change: { scopes: [...narrowedSet, 'tasks:admin'] },
      reason: 'Attempting to file credential.scopes for narrowed tasks:admin scope.',
    });
    expect(fileAdminChange.status).toBe(422);
    expect(fileAdminChange.json.code).toBe('ADMIN_SCOPE_NOT_ADMISSIBLE');

    // 3. Create a task to bind an until-task lift of projects:write
    const projectRes = await call(
      adminSess,
      'POST',
      '/projects',
      { name: `d7-proj-${tag()}`, description: 'd7 project' },
      { 'Idempotency-Key': idem('d7-proj') },
    );
    expect(projectRes.status).toBe(201);
    const taskRes = await call(adminSess, 'POST', '/tasks', {
      title: `d7-task-${tag()}`,
      description: 'd7 task',
      status: 'todo',
      project: projectRes.json.project.id,
    });
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.json.task.id);

    // Lift projects:write until-task with step-up
    const liftToken = await mintStepUp(adminSess.principalId, 'credential.edit', mainConn.credentialId);
    const liftedSet = [...narrowedSet, 'projects:write'];
    const liftRes = await call(adminSess, 'PATCH', `/credentials/${mainConn.credentialId}`, {
      scopes: liftedSet,
      stepUpToken: liftToken,
      lifetime: { choice: 'until-task', taskId },
      reason: 'Lift projects:write until the related task completes.',
    });
    expect(liftRes.status).toBe(200);
    expect(liftRes.json.edit.direction).toBe('widening');
    const approvalId = String(liftRes.json.edit.approvalId);

    // Check approval record carries scopeSource: 'account-role'
    const appRow = (
      await pool.query('SELECT edit_before, edit_approved FROM approvals WHERE id = $1', [approvalId])
    ).rows[0];
    expect(appRow.edit_before.scopeSource).toBe('account-role');
    expect(appRow.edit_approved.scopeSource).toBe('account-role');

    // Verify projects:write is now in force and scopes column was NOT rewritten
    const afterLiftRow = (
      await pool.query('SELECT scopes, narrowed_scopes FROM principal_credentials WHERE id = $1', [mainConn.credentialId])
    ).rows[0];
    expect(sorted(afterLiftRow.scopes)).toEqual(['approvals:write', 'tasks:read']);
    expect(sorted(afterLiftRow.narrowed_scopes)).toEqual(['tasks:admin']);

    const canCreateProj = await call(
      mainConn,
      'POST',
      '/projects',
      { name: `d7-lifted-${tag()}`, description: 'lifted' },
      { 'Idempotency-Key': idem('d7-lifted') },
    );
    expect(canCreateProj.status).toBe(201);

    // 4. Complete/archive task so until-task revert runs (m10: reverts narrowed_scopes only, never scopes)
    await pool.query("UPDATE tasks SET status = 'completed' WHERE id = $1", [taskId]);
    const sweep = await authorityEditExecutor.sweepReverts();
    expect(sweep.reverted).toBeGreaterThanOrEqual(1);

    const afterRevertRow = (
      await pool.query('SELECT scopes, narrowed_scopes FROM principal_credentials WHERE id = $1', [mainConn.credentialId])
    ).rows[0];
    expect(sorted(afterRevertRow.scopes)).toEqual(['approvals:write', 'tasks:read']);
    expect(sorted(afterRevertRow.narrowed_scopes)).toEqual(['projects:write', 'tasks:admin']);

    const refusedAgain = await call(
      mainConn,
      'POST',
      '/projects',
      { name: `d7-reverted-${tag()}`, description: 'reverted' },
      { 'Idempotency-Key': idem('d7-reverted') },
    );
    expect(refusedAgain.status).toBe(403);
  });

  it('d8 & m9 & m11: rotation preserves narrowed_scopes on both new and graced keys; old record without scopeSource reverts scopes only; E697 seed script seeds api/any keys, leaves mcp key untouched, is idempotent, and admits future scopes', async () => {
    const adminAcct = await makeAccount('admin', 'd8-admin');
    const adminSess = await sessionFor('d8-admin', adminAcct.id);
    const userAcct = await makeAccount('user', 'd8-user');
    const userSess = await sessionFor('d8-user', userAcct.id);
    const baseUserScopes = delegableScopes(scopesForRole('user'));

    const mainConn = await registerConnector(userSess, ['tasks:read'], 'mcp');
    expect((await appointMainViaRoute(userSess, mainConn.principalId)).status).toBe(200);
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';

    // 1. Narrow 'projects:write' on mainConn and rotate (d8, m9)
    const narrowedSet = baseUserScopes.filter((s: string) => s !== 'projects:write');
    expect(
      (await call(userSess, 'PATCH', `/credentials/${mainConn.credentialId}`, { scopes: narrowedSet })).status,
    ).toBe(200);

    const rotateRes = await call(adminSess, 'POST', `/credentials/${mainConn.credentialId}/rotate`, {
      graceHours: 24,
    });
    expect(rotateRes.status).toBe(201);
    const newCredId = String(rotateRes.json.id);
    const newSecret = String(rotateRes.json.secretOnce);
    const rotatedBearer: Bearer = {
      label: 'rotated-main',
      principalId: mainConn.principalId,
      credentialId: newCredId,
      secretOnce: newSecret,
      scopes: ['tasks:read'],
      headers: { Authorization: `Bearer ${newSecret}` },
    };

    const bothRows = await pool.query(
      'SELECT id, scopes, narrowed_scopes, grace_until FROM principal_credentials WHERE id = ANY($1::uuid[])',
      [[mainConn.credentialId, newCredId]],
    );
    const oldRow = bothRows.rows.find((r: any) => String(r.id) === mainConn.credentialId);
    const newRow = bothRows.rows.find((r: any) => String(r.id) === newCredId);
    expect(oldRow.grace_until).toBeTruthy();
    expect(sorted(oldRow.narrowed_scopes)).toEqual(['projects:write']);
    expect(sorted(newRow.narrowed_scopes)).toEqual(['projects:write']);

    // Both graced predecessor and new rotated key enforce the narrowing live over MCP
    expect((await mcpCall(mainConn, 'relayhall_brief_compile', { session: true })).json?.result?.isError).toBeFalsy();
    expect((await mcpCall(rotatedBearer, 'relayhall_brief_compile', { session: true })).json?.result?.isError).toBeFalsy();
    const graceCreate = await mcpCall(mainConn, 'relayhall_project_create', {
      name: `d8-grace-${tag()}`,
      description: 'grace key',
      idempotencyKey: idem('d8-grace'),
    });
    expect(graceCreate.json?.result?.isError).toBe(true);
    const newCreate = await mcpCall(rotatedBearer, 'relayhall_project_create', {
      name: `d8-new-${tag()}`,
      description: 'new key',
      idempotencyKey: idem('d8-new'),
    });
    expect(newCreate.json?.result?.isError).toBe(true);

    // 2. Old record without scopeSource: 'account-role' reverts scopes only and never touches narrowed_scopes (d8, m11)
    await pool.query(
      `UPDATE principal_credentials SET scopes = $2::jsonb, narrowed_scopes = $3::jsonb WHERE id = $1`,
      [newCredId, JSON.stringify(['tasks:read', 'phases:write']), JSON.stringify(['projects:write'])],
    );
    const oldApprovalId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO approvals
         (id, kind, status, requester_principal_id, grantee_principal_id, reason,
          requested_scopes, requested_rules, pending_expires_at,
          decided_by_principal_id, decided_at, session_evidence, decision_step_up,
          edit_object_type, edit_object_id, edit_before, edit_requested, edit_approved,
          edit_lifetime, edit_revert_at)
       VALUES ($1, 'authority-edit', 'approved', $2, $2, 'pre-S3 widening record',
               '[]'::jsonb, '[]'::jsonb, NOW(),
               $2, NOW(), '{"authMethod":"login_session"}'::jsonb, '{"tokenId":"pre-s3","method":"password"}'::jsonb,
               'credential', $3, $4::jsonb, $5::jsonb, $5::jsonb,
               'until-task', NOW() - INTERVAL '1 minute')`,
      [
        oldApprovalId,
        userAcct.id,
        newCredId,
        JSON.stringify({ scopes: ['tasks:read'], transport: 'mcp' }),
        JSON.stringify({ scopes: ['tasks:read', 'phases:write'], transport: 'mcp' }),
      ],
    );
    const oldSweep = await authorityEditExecutor.sweepReverts();
    expect(oldSweep.reverted).toBeGreaterThanOrEqual(1);
    const afterOldRevert = (
      await pool.query('SELECT scopes, narrowed_scopes FROM principal_credentials WHERE id = $1', [newCredId])
    ).rows[0];
    expect(sorted(afterOldRevert.scopes)).toEqual(['tasks:read']);
    expect(sorted(afterOldRevert.narrowed_scopes)).toEqual(['projects:write']);

    // 3. Pre-switch seed script E697 (d8): seeds api and any keys to stored, leaves mcp key untouched, idempotent on re-run
    const seedAcct = await makeAccount('user', 'd8-seed');
    const seedSess = await sessionFor('d8-seed', seedAcct.id);
    const seedConn = await registerConnector(seedSess, ['tasks:read'], 'mcp');
    const apiCred = await principalService.issueCredential({
      principalId: seedConn.principalId,
      scopes: ['tasks:read', 'projects:read'],
      label: 'seed-api',
      transport: 'api',
    });
    const anyCred = await principalService.issueCredential({
      principalId: seedConn.principalId,
      scopes: ['tasks:read'],
      label: 'seed-any',
      transport: 'any',
    });
    // Simulate an existing Main appointed before E717 (so narrowed_scopes is [] on all 3 keys)
    await pool.query('UPDATE principals SET owner_control_account_id = $1 WHERE id = $2', [
      seedAcct.id,
      seedConn.principalId,
    ]);

    const dryRunOut = await runSeedMainNarrowing(['--dry-run']);
    expect(dryRunOut.dryRun).toBe(true);
    const dryIds = dryRunOut.credentialsSeeded.map((c: any) => c.credentialId);
    expect(dryIds).toContain(apiCred.credentialId);
    expect(dryIds).toContain(anyCred.credentialId);
    expect(dryIds).not.toContain(seedConn.credentialId);

    const applyOut = await runSeedMainNarrowing(['--apply']);
    expect(applyOut.dryRun).toBe(false);
    const applyIds = applyOut.credentialsSeeded.map((c: any) => c.credentialId);
    expect(applyIds).toContain(apiCred.credentialId);
    expect(applyIds).toContain(anyCred.credentialId);
    expect(applyIds).not.toContain(seedConn.credentialId);

    const mcpAfterSeed = (
      await pool.query('SELECT narrowed_scopes FROM principal_credentials WHERE id = $1', [seedConn.credentialId])
    ).rows[0];
    const apiAfterSeed = (
      await pool.query('SELECT narrowed_scopes FROM principal_credentials WHERE id = $1', [apiCred.credentialId])
    ).rows[0];
    const anyAfterSeed = (
      await pool.query('SELECT narrowed_scopes FROM principal_credentials WHERE id = $1', [anyCred.credentialId])
    ).rows[0];
    expect(mcpAfterSeed.narrowed_scopes).toEqual([]);
    expect(sorted(apiAfterSeed.narrowed_scopes)).toEqual(
      sorted(baseUserScopes.filter((s: string) => s !== 'tasks:read' && s !== 'projects:read')),
    );
    expect(sorted(anyAfterSeed.narrowed_scopes)).toEqual(
      sorted(baseUserScopes.filter((s: string) => s !== 'tasks:read')),
    );

    // Audit row recorded with metadata.seed = 'E697'
    const seedAudits = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'credential.edit' AND resource_id = $1 AND metadata->>'seed' = 'E697'`,
      [apiCred.credentialId],
    );
    expect(seedAudits.rows.length).toBe(1);

    // Re-running changes nothing
    const rerunOut = await runSeedMainNarrowing(['--apply']);
    expect(rerunOut.credentialsSeeded.filter((c: any) => c.connectorId === seedConn.principalId)).toEqual([]);

    // Later scope shipped in the role catalogue reaches a seeded key because it was not in narrowed_scopes at seed time
    const chain = await delegationService.resolveChain(seedConn.principalId);
    const futureRoleScopes = [...scopesForRole('user'), 'future:read'];
    const futureDelegable = [...baseUserScopes, 'future:read'];
    const futureEffective = delegationService.effectiveScopes(
      chain,
      futureDelegable.filter((s: string) => !apiAfterSeed.narrowed_scopes.includes(s)),
      futureRoleScopes,
    );
    expect(futureEffective).toContain('future:read');
  });

  it('d15 & m24 (E703): pinned Main files api credential request for one scope; decider view states real resulting scope set and pin; collected key and direct-issued key bind narrowed_scopes = base minus asked', async () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const adminAcct = await makeAccount('admin', 'd15-admin');
    const adminSess = await sessionFor('d15-admin', adminAcct.id);
    const baseAdminScopes = delegableScopes(scopesForRole('admin'));
    expect(sorted(baseAdminScopes)).toEqual(ADMIN_MAIN_DERIVED);

    const projRes = await call(adminSess, 'POST', '/projects', {
      name: `d15-proj-${tag()}`,
      description: 'd15 project',
    });
    expect(projRes.status).toBe(201);
    const taskRes = await call(adminSess, 'POST', '/tasks', {
      title: `d15-task-${tag()}`,
      description: 'd15 related task',
      status: 'todo',
      project: projRes.json.project.id,
    });
    expect(taskRes.status).toBe(201);
    const relatedTaskId = String(taskRes.json.task.id);

    const mainConn = await registerConnector(adminSess, ['tasks:read'], 'mcp');
    await appointMainViaRoute(adminSess, mainConn.principalId);

    // Bootstrap the MCP session for mainConn
    const brief = await mcpCall(mainConn, 'relayhall_brief_compile', { session: true });
    expect(brief.status).toBe(200);

    // Pinned Main (mcp) files a credential request for a new key pinned to 'api' carrying ONE scope ('tasks:read') via MCP tool
    const filedMcp = await mcpCall(mainConn, 'relayhall_access_request', {
      action: 'file',
      kind: 'credential',
      requestedScopes: ['tasks:read'],
      requestedTransport: 'api',
      relatedTaskId,
      reason: 'Need a dedicated API-pinned key carrying only tasks:read for a script.',
    });
    const filedText = String(filedMcp.json?.result?.content?.[0]?.text ?? '');
    const filedPayload = JSON.parse(filedText);
    const approvalId = String(filedPayload.approval.id);

    // Decider reads GET /approvals/:id — effectiveAfterIssue must be ['tasks:read'], NOT every derived scope (kills m24)
    const detail = await call(adminSess, 'GET', `/approvals/${approvalId}`);
    expect(detail.status).toBe(200);
    const credBlock = detail.json.decision?.credential;
    expect(credBlock).toBeDefined();
    expect(credBlock.effectiveAfterIssue).toEqual(['tasks:read']);
    expect(credBlock.effectiveTransport).toBe('api');
    expect(credBlock.scopeSource).toBe('account-role');

    // Approve and collect via MCP
    const approveRes = await call(adminSess, 'POST', `/approvals/${approvalId}/approve`, {
      stepUpToken: await mintStepUp(adminAcct.id, 'approval.decide', approvalId),
    });
    expect(approveRes.status).toBe(200);

    const collectMcp = await mcpCall(mainConn, 'relayhall_access_request', {
      action: 'collect',
      approvalId,
    });
    const collectPayload = JSON.parse(String(collectMcp.json?.result?.content?.[0]?.text ?? ''));
    const collectedCredId = String(collectPayload.credential.id ?? collectPayload.credential.credentialId);
    const collectedSecret = String(collectPayload.secretOnce ?? collectPayload.credential.secretOnce);

    // Check DB row of collected key: scopes = ['tasks:read'], narrowed_scopes = base minus ['tasks:read'] (every derived admin scope but one)
    const collectedRow = (
      await pool.query('SELECT scopes, narrowed_scopes, transport FROM principal_credentials WHERE id = $1', [collectedCredId])
    ).rows[0];
    expect(collectedRow.scopes).toEqual(['tasks:read']);
    expect(collectedRow.transport).toBe('api');
    expect(sorted(collectedRow.narrowed_scopes)).toEqual(sorted(baseAdminScopes.filter((s: string) => s !== 'tasks:read')));
    expect(collectedRow.narrowed_scopes.length).toBe(ADMIN_MAIN_DERIVED.length - 1);

    // Collected key works over REST for tasks:read (200) and is refused for projects:write (403)
    const collectedBearer: Bearer = {
      label: 'collected-api',
      principalId: mainConn.principalId,
      credentialId: collectedCredId,
      secretOnce: collectedSecret,
      scopes: ['tasks:read'],
      headers: { Authorization: `Bearer ${collectedSecret}` },
    };
    const tasksRead = await call(collectedBearer, 'GET', '/tasks');
    expect(tasksRead.status).toBe(200);
    const projWrite = await call(
      collectedBearer,
      'POST',
      '/projects',
      { name: `d15-refused-${tag()}`, description: 'not held' },
      { 'Idempotency-Key': idem('d15-proj') },
    );
    expect(projWrite.status).toBe(403);

    // Direct session issuance (POST /principals/:id/credentials) on appointed Main also binds narrowed_scopes = base minus asked (E703)
    const directIssue = await call(adminSess, 'POST', `/principals/${mainConn.principalId}/credentials`, {
      scopes: ['projects:read'],
      transport: 'api',
      label: `direct-api-${tag()}`,
    });
    expect(directIssue.status).toBe(201);
    const directCredId = String(directIssue.json.id ?? directIssue.json.credential?.id);
    const directRow = (
      await pool.query('SELECT scopes, narrowed_scopes, transport FROM principal_credentials WHERE id = $1', [directCredId])
    ).rows[0];
    expect(directRow.scopes).toEqual(['projects:read']);
    expect(directRow.transport).toBe('api');
    expect(sorted(directRow.narrowed_scopes)).toEqual(sorted(baseAdminScopes.filter((s: string) => s !== 'projects:read')));
  });

  it('d19 & m25 & m29 (E705, E717): appointing Main requires step-up bound to principal.owner_control; removal needs none; appointment seeds existing non-MCP keys while MCP key derives in full; re-appointment seeds again and drops an earlier lift', async () => {
    const userAcct = await makeAccount('user', 'd19-user');
    const userSess = await sessionFor('d19-user', userAcct.id);
    const baseUserScopes = delegableScopes(scopesForRole('user'));

    // Connector before appointment has both an 'mcp' key and an 'api' key with ['tasks:read']
    const conn = await registerConnector(userSess, ['tasks:read'], 'mcp');
    const apiIssued = await principalService.issueCredential({
      principalId: conn.principalId,
      scopes: ['tasks:read'],
      label: 'd19-api',
      transport: 'api',
    });
    const apiBearer: Bearer = {
      label: 'd19-api',
      principalId: conn.principalId,
      credentialId: apiIssued.credentialId,
      secretOnce: apiIssued.fullKey,
      scopes: ['tasks:read'],
      headers: { Authorization: `Bearer ${apiIssued.fullKey}` },
    };

    // 1. No stepUpToken -> refused 403 STEP_UP_REQUIRED with RFC 9470 stepUp challenge (kills m25)
    const noToken = await call(userSess, 'POST', `/principals/${conn.principalId}/owner-control`, {
      enabled: true,
      reason: 'Missing step-up token',
    });
    expect(noToken.status).toBe(403);
    expect(noToken.json.code).toBe('STEP_UP_REQUIRED');
    expect(noToken.json.stepUp).toMatchObject({
      error: 'insufficient_user_authentication',
      action: 'principal.owner_control',
      targetId: conn.principalId,
      max_age: 0,
    });

    // 2. Wrong binding (wrong targetId) -> refused 403
    const wrongTargetToken = await mintStepUp(userSess.principalId, 'principal.owner_control', crypto.randomUUID());
    const wrongTarget = await call(userSess, 'POST', `/principals/${conn.principalId}/owner-control`, {
      enabled: true,
      reason: 'Wrong target binding',
      stepUpToken: wrongTargetToken,
    });
    expect(wrongTarget.status).toBe(403);

    // 3. Valid step-up appoints Main AND seeds the non-MCP key in the same transaction (E717, kills m29)
    const appointed = await appointMainViaRoute(userSess, conn.principalId);
    expect(appointed.status).toBe(200);
    expect(appointed.json.ownerControlAccountId).toBe(userAcct.id);

    const mcpRow = (
      await pool.query('SELECT narrowed_scopes FROM principal_credentials WHERE id = $1', [conn.credentialId])
    ).rows[0];
    const apiRow = (
      await pool.query('SELECT narrowed_scopes FROM principal_credentials WHERE id = $1', [apiIssued.credentialId])
    ).rows[0];
    expect(mcpRow.narrowed_scopes).toEqual([]);
    expect(sorted(apiRow.narrowed_scopes)).toEqual(
      sorted(baseUserScopes.filter((s: string) => s !== 'tasks:read')),
    );

    const e717Audits = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'credential.edit' AND resource_id = $1 AND metadata->>'seed' = 'E717'`,
      [apiIssued.credentialId],
    );
    expect(e717Audits.rows.length).toBe(1);

    // With switch ON: mcp key derives in full (every ordinary-Account scope), while api key stays at stored ['tasks:read']
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const mcpChain = await delegationService.resolveChain(conn.principalId);
    const mcpInForce = delegationService.scopesInForce(
      mcpChain,
      { scopes: ['tasks:read'], narrowed_scopes: mcpRow.narrowed_scopes },
      'user',
    );
    expect(sorted(mcpInForce.scopes)).toEqual(ORDINARY_MAIN_DERIVED);
    expect(
      (
        await call(
          apiBearer,
          'POST',
          '/projects',
          { name: `d19-seeded-${tag()}`, description: 'api key seeded' },
          { 'Idempotency-Key': idem('d19-seeded') },
        )
      ).status,
    ).toBe(403);

    // 4. Owner lifts projects:write on the api key
    const liftToken = await mintStepUp(userSess.principalId, 'credential.edit', apiIssued.credentialId);
    const liftRes = await call(userSess, 'PATCH', `/credentials/${apiIssued.credentialId}`, {
      scopes: ['tasks:read', 'projects:write'],
      stepUpToken: liftToken,
      lifetime: { choice: 'keep' },
    });
    expect(liftRes.status).toBe(200);
    expect(
      (
        await call(
          apiBearer,
          'POST',
          '/projects',
          { name: `d19-lifted-${tag()}`, description: 'api key lifted' },
          { 'Idempotency-Key': idem('d19-lifted') },
        )
      ).status,
    ).toBe(201);

    // 5. Removing Main appointment needs NO step-up
    const removed = await call(userSess, 'POST', `/principals/${conn.principalId}/owner-control`, {
      enabled: false,
      reason: 'Removing Main appointment without step-up',
    });
    expect(removed.status).toBe(200);
    expect(removed.json.ownerControlAccountId).toBeNull();

    // 6. Re-appointing as Main seeds again and drops the earlier lift on the non-MCP key (E717, Check Note N5)
    const reappointed = await appointMainViaRoute(userSess, conn.principalId);
    expect(reappointed.status).toBe(200);
    const apiRowAfterReappoint = (
      await pool.query('SELECT narrowed_scopes FROM principal_credentials WHERE id = $1', [apiIssued.credentialId])
    ).rows[0];
    expect(sorted(apiRowAfterReappoint.narrowed_scopes)).toEqual(
      sorted(baseUserScopes.filter((s: string) => s !== 'tasks:read')),
    );
    expect(
      (
        await call(
          apiBearer,
          'POST',
          '/projects',
          { name: `d19-reappointed-${tag()}`, description: 'lift dropped on re-appointment' },
          { 'Idempotency-Key': idem('d19-reappointed') },
        )
      ).status,
    ).toBe(403);
  });
});
