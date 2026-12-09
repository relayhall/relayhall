/**
 * F2 · MAIN S6 — Live Disclosure & Surface Agreement Drill (`d12`, `m19`).
 *
 * Ratified design: MAIN-DERIVES-REFOLD-DRAFT-2026-11-04-v5 §§3.6, 7 row S6, 8.6, 11 (`d12`, `m19`)
 * (owner rulings E204, E689, E697, E698, E713, E717, E721).
 *
 * Verifies against a live disposable PostgreSQL database and the production router + MCP ingress + CLI:
 *  - `d12` (Agreement across all four disclosure planes):
 *    `GET /principals/me`, MCP `relayhall_principal_whoami` (text and detailed),
 *    `POST /principals/me/brief` / MCP `relayhall_brief_compile` (`{session: true}`),
 *    `GET /principals/me/effective-access` / MCP `relayhall_access_preview`,
 *    CLI `relayhall whoami`,
 *    `GET /principals/me/connectors` ("My connections" read model),
 *    `GET /principals/:id/credentials`,
 *    and the decider views (`GET /approvals/:id` for credential issue and authority-edit)
 *    all agree on:
 *      1. Appointed Main `mcp` credential deriving from `admin` Account (`source: 'account-role'`,
 *         every delegable scope, narrowed scope subtracted everywhere, `mintCeiling` = the non-admin non-excluded scopes minus narrowed);
 *      2. Appointed Main `api` credential seeded at appointment to its stored list (`source: 'account-role'`,
 *         `narrowedScopes` = every derived scope but the 3 stored ones, `effectiveScopes` = 3 stored scopes, `storedScopes` preserved);
 *      3. Unappointed sibling Connector credential (`source: 'credential'`, `ownerControl: false`);
 *      4. Rollout switch `off` fallback (`source: 'credential'`, `stored minus narrowed`);
 *      5. Audit metadata on `principal.owner_control`, `principal.role.changed`, `credential.edit`,
 *         and `task.account_disposition` carries `scopeSource` and derived scope sets;
 *      6. Secret-leak check: no key value (`rh_<env>_<keyId>.<secret>`), `secret_hash`, or `secret_ciphertext`
 *         appears anywhere in any disclosure response.
 *  - `m19`: Mutant check (`whoami` / `/principals/me` printing stored list as current) is directly refuted
 *    by `d12` because the Main `mcp` credential's stored list is `['tasks:read', 'principals:read']` (2 scopes)
 *    while every surface asserts the derived set minus the narrowed `services:write`. Every count here is derived
 *    from the scope map (MINTABLE_SCOPES), never written by hand.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { execFile } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error(
    'RELAYHALL_TEST_DB_URL is required: the S6 disclosure live drill runs against a disposable PostgreSQL database.',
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
  throw new Error('S6 disclosure live drill refuses a non-disposable database target');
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
  RELAYHALL_TELEMETRY_PEPPERS: JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: 'test',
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
const { stepUpService } = require('../services/StepUpService');
const { scopesForRole, delegableScopes } = require('../utils/identityScopes');
const { AGENT_EXCLUDED_SCOPES } = require('../services/AgentMintService');
// The Main scope sets, derived from the scope map's own definitions (never a
// hand count, so a new mintable scope needs no edit here): an administrator
// Account's Main derives every mintable scope but root and the enrolment-only
// holds:write; an ordinary Account's Main has no *:admin scope.
const { MINTABLE_SCOPES, ROOT_SCOPE } = require('../utils/scopeMap');
const ADMIN_MAIN_DERIVED: string[] = (MINTABLE_SCOPES as string[])
  .filter((s: string) => s !== ROOT_SCOPE && s !== 'holds:write')
  .sort();
const ORDINARY_MAIN_DERIVED: string[] = ADMIN_MAIN_DERIVED.filter((s: string) => !s.endsWith(':admin'));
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
  keyId: string;
  secretOnce: string;
  scopes: string[];
  serviceId?: string;
}
interface Answer {
  status: number;
  json: any;
  rawText: string;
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
  const rawText = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(rawText);
  } catch {
    json = null;
  }
  return { status: response.status, json, rawText };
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
  const rawText = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(rawText);
  } catch {
    json = null;
  }
  return { status: response.status, json, rawText };
}

const mcpText = (answer: Answer): string => String(answer.json?.result?.content?.[0]?.text ?? '');
const mcpFailed = (answer: Answer): boolean => Boolean(answer.json?.result?.isError) || Boolean(answer.json?.error);

const TOKEN_LEAK_PATTERN = /rh_(live|dev)_[A-Za-z0-9]{6,64}\.[A-Za-z0-9_-]{20,128}/;

function assertNoSecretLeak(text: string, knownSecrets: string[]): void {
  expect(text).not.toMatch(TOKEN_LEAK_PATTERN);
  expect(text).not.toMatch(/secret_hash|secret_ciphertext|secretOnce/);
  for (const secret of knownSecrets) {
    expect(text).not.toContain(secret);
    const suffix = secret.split('.')[1];
    if (suffix) expect(text).not.toContain(suffix);
  }
}

const tag = (): string => crypto.randomBytes(5).toString('hex');

async function makeAccount(role: string, label = 'acct'): Promise<{ id: string; handle: string }> {
  const handle = `s6-${label}-${tag()}`;
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id, handle`,
    [handle, role],
  );
  return { id: String(result.rows[0].id), handle };
}

async function loginAs(account: { id: string; handle: string }): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId: account.id });
  return {
    label: account.handle,
    principalId: account.id,
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` },
  };
}

async function mintStepUpToken(principalId: string, action: string, targetId: string): Promise<string> {
  const minted = await stepUpService.mint(principalId, action, targetId.toLowerCase(), 'password');
  return minted.token;
}

async function makeConnector(
  owner: Caller,
  scopes: string[],
  transport: 'any' | 'mcp' | 'api' = 'mcp',
  label = 'conn',
): Promise<Bearer> {
  const slug = `s6-${label}-${tag()}`;
  const registered = await call(owner, 'POST', '/services', {
    slug,
    name: `S6 ${label} ${slug}`,
    description: `S6 connector ${slug}`,
    kind: 'connector',
    issueCredential: { scopes, label: slug, transport },
  });
  expect(registered.status).toBe(201);
  const row = await pool.query('SELECT id, principal_id FROM services WHERE slug = $1', [slug]);
  const serviceId = String(row.rows[0].id);
  const principalId = String(row.rows[0].principal_id);
  const secretOnce = String(registered.json.onboarding.credential.secretOnce);
  return {
    label: slug,
    principalId,
    credentialId: String(registered.json.onboarding.credential.credentialId),
    keyId: String(registered.json.onboarding.credential.keyId),
    secretOnce,
    scopes,
    serviceId,
    headers: { Authorization: `Bearer ${secretOnce}` },
  };
}

function runCliWhoami(token: string): Promise<string> {
  const cliPath = path.resolve(__dirname, '../../../cli/relayhall');
  return new Promise((resolve, reject) => {
    execFile(
      'python3',
      [cliPath, 'whoami'],
      {
        env: {
          ...process.env,
          RELAYHALL_API_URL: origin,
          RELAYHALL_TOKEN: token,
          RELAYHALL_CONFIG_DIR: '/tmp/relayhall-s6-empty-config',
        },
        encoding: 'utf8',
        timeout: 15_000,
      },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout));
      },
    );
  });
}

describe('F2 · MAIN S6 — Live Disclosure & Surface Agreement Drill (d12, m19)', () => {
  const savedSwitch = process.env.RELAYHALL_MAIN_DERIVATION;

  beforeAll(async () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const app = buildApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    origin = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (savedSwitch === undefined) delete process.env.RELAYHALL_MAIN_DERIVATION;
    else process.env.RELAYHALL_MAIN_DERIVATION = savedSwitch;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  afterEach(() => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
  });

  test('d12 & m19: /principals/me, MCP whoami, session brief, effective-access / access_preview, CLI whoami, /me/connectors, /:id/credentials, and decider views agree on Main and non-Main credentials with zero secret leaks', async () => {
    // Verify negative control for leak detector first
    expect(TOKEN_LEAK_PATTERN.test('rh_dev_ab12cd34ef56.SECRETVALUE0000000000')).toBe(true);

    const adminAcct = await makeAccount('admin', 'admin');
    const adminSession = await loginAs(adminAcct);

    // 1. Create Main connector with a 2-scope MCP credential (stored: tasks:read, principals:read)
    // and add a 3-scope API credential on the same connector (stored: tasks:read, principals:read, reports:read)
    const storedMcpScopes = ['tasks:read', 'principals:read'];
    const mainMcp = await makeConnector(adminSession, storedMcpScopes, 'mcp', 'main');
    const storedApiScopes = ['tasks:read', 'reports:read', 'principals:read'];
    const issuedApi = await principalService.issueCredential(
      {
        principalId: mainMcp.principalId,
        scopes: storedApiScopes,
        transport: 'api',
        label: 'Main API script',
      },
      { principalId: adminAcct.id, handle: adminAcct.handle, authMethod: 'session' },
    );
    const mainApi: Bearer = {
      label: `${mainMcp.label}-api`,
      principalId: mainMcp.principalId,
      credentialId: issuedApi.credentialId,
      keyId: issuedApi.keyId,
      secretOnce: issuedApi.fullKey,
      scopes: storedApiScopes,
      headers: { Authorization: `Bearer ${issuedApi.fullKey}` },
    };

    // 2. Create an unappointed sibling Connector with a 2-scope MCP credential
    const siblingStoredScopes = ['tasks:read', 'principals:read'];
    const sibling = await makeConnector(adminSession, siblingStoredScopes, 'mcp', 'sibling');
    const allSecrets = [mainMcp.secretOnce, mainApi.secretOnce, sibling.secretOnce];

    // 3. Appoint Main via POST /principals/:id/owner-control (E717 seeds non-MCP key to stored list)
    const appointToken = await mintStepUpToken(adminAcct.id, 'principal.owner_control', mainMcp.principalId);
    const appointed = await call(adminSession, 'POST', `/principals/${mainMcp.principalId}/owner-control`, {
      enabled: true,
      reason: 'S6 disclosure agreement drill d12',
      stepUpToken: appointToken,
    });
    expect(appointed.status).toBe(200);

    // 4. Narrow `services:write` on the Main MCP credential via PATCH /credentials/:id
    const fullAdminDerived: string[] = delegableScopes(scopesForRole('admin'));
    expect([...fullAdminDerived].sort()).toEqual(ADMIN_MAIN_DERIVED);
    const narrowedMcpScope = 'services:write';
    const expectedMcpEffective = fullAdminDerived.filter((s: string) => s !== narrowedMcpScope);
    expect(expectedMcpEffective).toHaveLength(ADMIN_MAIN_DERIVED.length - 1);
    const expectedMcpMintCeiling = expectedMcpEffective.filter(
      (s: string) => s !== 'root' && !s.endsWith(':admin') && !AGENT_EXCLUDED_SCOPES.has(s),
    );
    // The non-admin derived scopes minus AGENT_EXCLUDED_SCOPES (the narrowed services:write is one of them).
    expect([...expectedMcpMintCeiling].sort()).toEqual(
      ORDINARY_MAIN_DERIVED.filter((s: string) => s !== narrowedMcpScope && !AGENT_EXCLUDED_SCOPES.has(s)),
    );

    const narrowRes = await call(adminSession, 'PATCH', `/credentials/${mainMcp.credentialId}`, {
      scopes: expectedMcpEffective,
      transport: 'mcp',
    });
    expect(narrowRes.status).toBe(200);

    // ── Plane 1: GET /principals/me & MCP relayhall_principal_whoami ──
    // Note: Main MCP credential is pinned to 'mcp', so test MCP whoami (text + detailed) on mainMcp
    // and GET /principals/me + CLI whoami on mainApi (pinned to 'api') + an 'any'-pinned Main credential!
    const storedAnyScopes = ['tasks:read', 'principals:read'];
    const issuedAny = await principalService.issueCredential(
      {
        principalId: mainMcp.principalId,
        scopes: storedAnyScopes,
        narrowedScopes: [narrowedMcpScope],
        transport: 'any',
        label: 'Main Any key',
      },
      { principalId: adminAcct.id, handle: adminAcct.handle, authMethod: 'session' },
    );
    const mainAny: Bearer = {
      label: `${mainMcp.label}-any`,
      principalId: mainMcp.principalId,
      credentialId: issuedAny.credentialId,
      keyId: issuedAny.keyId,
      secretOnce: issuedAny.fullKey,
      scopes: storedAnyScopes,
      headers: { Authorization: `Bearer ${issuedAny.fullKey}` },
    };
    allSecrets.push(mainAny.secretOnce);

    // A. GET /principals/me on mainAny
    const meAny = await call(mainAny, 'GET', '/principals/me');
    expect(meAny.status).toBe(200);
    assertNoSecretLeak(meAny.rawText, allSecrets);
    // m19 check: scopes is the effective derived list (every derived scope but the narrowed one), NOT the 2-scope stored list
    expect(meAny.json.scopes).toEqual(expectedMcpEffective);
    expect(meAny.json.scopes).not.toEqual(storedAnyScopes);
    expect(meAny.json.delegableScopes).toEqual([]);
    expect(meAny.json.authority).toEqual({
      source: 'account-role',
      accountPrincipalId: adminAcct.id,
      accountRole: 'admin',
      narrowedScopes: [narrowedMcpScope],
      storedScopes: storedAnyScopes,
      ownerControl: true,
      oauthMainTransition: false,
      mintCeiling: expectedMcpMintCeiling,
    });

    // B. MCP relayhall_principal_whoami (text and detailed) on mainMcp and mainAny
    for (const caller of [mainMcp, mainAny]) {
      const whoamiTextRes = await mcpCall(caller, 'relayhall_principal_whoami', {});
      expect(mcpFailed(whoamiTextRes)).toBe(false);
      assertNoSecretLeak(whoamiTextRes.rawText, allSecrets);
      const textOut = mcpText(whoamiTextRes);
      // m19 check: whoami prints effective scopes and source + narrowed
      expect(textOut).toContain(`scopes: ${expectedMcpEffective.join(', ')}`);
      expect(textOut).toContain('source: account role admin, narrowed: services:write');

      const whoamiDetailedRes = await mcpCall(caller, 'relayhall_principal_whoami', { response_format: 'detailed' });
      expect(mcpFailed(whoamiDetailedRes)).toBe(false);
      assertNoSecretLeak(whoamiDetailedRes.rawText, allSecrets);
      const detailedObj = JSON.parse(mcpText(whoamiDetailedRes));
      expect(detailedObj.scopes).toEqual(expectedMcpEffective);
      expect(detailedObj.delegableScopes).toEqual([]);
      expect(detailedObj.authority).toEqual({
        source: 'account-role',
        accountPrincipalId: adminAcct.id,
        accountRole: 'admin',
        narrowedScopes: [narrowedMcpScope],
        storedScopes: caller.scopes,
        ownerControl: true,
        oauthMainTransition: false,
        mintCeiling: expectedMcpMintCeiling,
      });
    }

    // C. POST /principals/me/brief and MCP relayhall_brief_compile ({session: true})
    const briefRest = await call(mainAny, 'POST', '/principals/me/brief', {});
    expect(briefRest.status).toBe(200);
    assertNoSecretLeak(briefRest.rawText, allSecrets);
    expect(briefRest.json.brief).toContain('"scopeSource": "account-role"');
    expect(briefRest.json.brief).toContain('"accountRole": "admin"');
    expect(briefRest.json.brief).toContain('"narrowedScopes": [\n      "services:write"\n    ]');
    expect(briefRest.json.brief).toContain('"tasks:admin"');

    const briefMcp = await mcpCall(mainMcp, 'relayhall_brief_compile', { session: true });
    expect(mcpFailed(briefMcp)).toBe(false);
    assertNoSecretLeak(briefMcp.rawText, allSecrets);
    const briefMcpText = mcpText(briefMcp);
    expect(briefMcpText).toContain('"scopeSource": "account-role"');
    expect(briefMcpText).toContain('"accountRole": "admin"');
    expect(briefMcpText).toContain('"narrowedScopes": [\n      "services:write"\n    ]');

    // D. GET /principals/me/effective-access and MCP relayhall_access_preview
    const effAccessRest = await call(mainAny, 'GET', '/principals/me/effective-access');
    expect(effAccessRest.status).toBe(200);
    assertNoSecretLeak(effAccessRest.rawText, allSecrets);
    expect(effAccessRest.json.access.envelope.scopes).toEqual(expectedMcpEffective);

    const effAccessMcp = await mcpCall(mainMcp, 'relayhall_access_preview', {});
    expect(mcpFailed(effAccessMcp)).toBe(false);
    assertNoSecretLeak(effAccessMcp.rawText, allSecrets);
    const previewObj = JSON.parse(mcpText(effAccessMcp));
    expect(previewObj.access.envelope.scopes).toEqual(expectedMcpEffective);

    // E. CLI `relayhall whoami` on mainAny and mainApi
    const cliAnyOut = await runCliWhoami(mainAny.secretOnce);
    assertNoSecretLeak(cliAnyOut, allSecrets);
    expect(cliAnyOut).toContain(`scopes: ${expectedMcpEffective.join(', ')}`);
    expect(cliAnyOut).toContain('source: account role admin, narrowed: services:write');

    // Check mainApi (seeded at appointment to its 3 stored scopes; every other derived scope narrowed)
    const expectedApiNarrowed = fullAdminDerived.filter((s: string) => !storedApiScopes.includes(s));
    expect(expectedApiNarrowed).toHaveLength(ADMIN_MAIN_DERIVED.length - storedApiScopes.length);
    const meApi = await call(mainApi, 'GET', '/principals/me');
    expect(meApi.status).toBe(200);
    assertNoSecretLeak(meApi.rawText, allSecrets);
    expect(meApi.json.scopes).toEqual(storedApiScopes);
    expect(meApi.json.authority).toEqual({
      source: 'account-role',
      accountPrincipalId: adminAcct.id,
      accountRole: 'admin',
      narrowedScopes: expectedApiNarrowed,
      storedScopes: storedApiScopes,
      ownerControl: true,
      oauthMainTransition: false,
      mintCeiling: storedApiScopes,
    });
    const cliApiOut = await runCliWhoami(mainApi.secretOnce);
    assertNoSecretLeak(cliApiOut, allSecrets);
    expect(cliApiOut).toContain(`scopes: ${storedApiScopes.join(', ')}`);
    expect(cliApiOut).toContain(`source: account role admin, narrowed: ${expectedApiNarrowed.join(', ')}`);

    // F. Unappointed sibling Connector credential agrees across all surfaces on source: 'credential'
    const siblingWhoami = await mcpCall(sibling, 'relayhall_principal_whoami', {});
    expect(mcpFailed(siblingWhoami)).toBe(false);
    assertNoSecretLeak(siblingWhoami.rawText, allSecrets);
    expect(mcpText(siblingWhoami)).toContain(`scopes: ${siblingStoredScopes.join(', ')}`);
    expect(mcpText(siblingWhoami)).toContain('source: credential, narrowed: none');

    const siblingDetailed = JSON.parse(
      mcpText(await mcpCall(sibling, 'relayhall_principal_whoami', { response_format: 'detailed' })),
    );
    expect(siblingDetailed.scopes).toEqual(siblingStoredScopes);
    expect(siblingDetailed.authority).toEqual({
      source: 'credential',
      accountPrincipalId: adminAcct.id,
      accountRole: 'admin',
      narrowedScopes: [],
      storedScopes: siblingStoredScopes,
      ownerControl: false,
      oauthMainTransition: false,
      mintCeiling: siblingStoredScopes,
    });

    // G. GET /principals/me/connectors ("My connections") and GET /principals/:id/credentials
    const myConnectors = await call(adminSession, 'GET', '/principals/me/connectors');
    expect(myConnectors.status).toBe(200);
    assertNoSecretLeak(myConnectors.rawText, allSecrets);
    const mainConnRow = myConnectors.json.connectors.find((c: any) => c.principalId === mainMcp.principalId);
    expect(mainConnRow).toBeDefined();
    expect(mainConnRow.ownerControl).toBe(true);

    const listCreds = await call(adminSession, 'GET', `/principals/${mainMcp.principalId}/credentials`);
    expect(listCreds.status).toBe(200);
    assertNoSecretLeak(listCreds.rawText, allSecrets);

    for (const credId of [mainMcp.credentialId, mainApi.credentialId, mainAny.credentialId]) {
      const fromMyConn = mainConnRow.credentials.find((c: any) => c.id === credId);
      const fromList = listCreds.json.credentials.find((c: any) => c.id === credId);
      expect(fromMyConn).toBeDefined();
      expect(fromList).toBeDefined();
      expect(fromMyConn.scopeSource).toBe('account-role');
      expect(fromList.scopeSource).toBe('account-role');
      expect(fromMyConn.effectiveScopes).toEqual(fromList.effectiveScopes);
      expect(fromMyConn.narrowedScopes).toEqual(fromList.narrowedScopes);
      expect(fromMyConn.scopes).toEqual(fromList.scopes);
    }

    const mcpCredInConn = mainConnRow.credentials.find((c: any) => c.id === mainMcp.credentialId);
    expect(mcpCredInConn.scopes).toEqual(storedMcpScopes);
    expect(mcpCredInConn.narrowedScopes).toEqual([narrowedMcpScope]);
    expect(mcpCredInConn.effectiveScopes).toEqual(expectedMcpEffective);

    const apiCredInConn = mainConnRow.credentials.find((c: any) => c.id === mainApi.credentialId);
    expect(apiCredInConn.scopes).toEqual(storedApiScopes);
    expect(apiCredInConn.narrowedScopes).toEqual(expectedApiNarrowed);
    expect(apiCredInConn.effectiveScopes).toEqual(storedApiScopes);

    // Sibling connector in /me/connectors and /:id/credentials
    const siblingConnRow = myConnectors.json.connectors.find((c: any) => c.principalId === sibling.principalId);
    expect(siblingConnRow.ownerControl).toBe(false);
    expect(siblingConnRow.credentials[0]).toMatchObject({
      id: sibling.credentialId,
      scopes: siblingStoredScopes,
      narrowedScopes: [],
      effectiveScopes: siblingStoredScopes,
      scopeSource: 'credential',
    });

    // H. Decider views (GET /approvals/:id for authority-edit and credential request on Main)
    const editFiling = await call(mainApi, 'POST', '/delegation/access-requests', {
      kind: 'authority-edit',
      object: { type: 'credential' },
      addScopes: ['tasks:write'],
      reason: 'S6 decider view disclosure test for authority-edit on Main',
    });
    expect(editFiling.status).toBe(202);
    const editApprovalId = editFiling.json.approval.id;

    const editDeciderView = await call(adminSession, 'GET', `/approvals/${editApprovalId}`);
    expect(editDeciderView.status).toBe(200);
    assertNoSecretLeak(editDeciderView.rawText, allSecrets);
    const editCtx = editDeciderView.json.decision;
    expect(editCtx).toBeDefined();
    expect(editCtx.requestingCredential).toMatchObject({
      id: mainApi.credentialId,
      scopes: storedApiScopes,
      storedScopes: storedApiScopes,
      narrowedScopes: expectedApiNarrowed,
      effectiveScopes: storedApiScopes,
      scopeSource: 'account-role',
    });
    expect(editCtx.authorityEdit).toMatchObject({
      scopeSource: 'account-role',
      narrowedScopes: expectedApiNarrowed,
      added: ['tasks:write'],
    });

    const withoutSkillsWrite = expectedMcpEffective.filter((s: string) => s !== 'skills:write');
    expect((await call(adminSession, 'PATCH', `/credentials/${mainMcp.credentialId}`, {
      scopes: withoutSkillsWrite,
      transport: 'mcp',
    })).status).toBe(200);
    expect((await call(adminSession, 'PATCH', `/credentials/${mainAny.credentialId}`, {
      scopes: withoutSkillsWrite,
      transport: 'any',
    })).status).toBe(200);

    const credProj = await call(adminSession, 'POST', '/projects', {
      name: `s6-cred-proj-${tag()}`,
      description: 'S6 credential filing project',
    });
    expect(credProj.status).toBe(201);
    const credTask = await call(adminSession, 'POST', '/tasks', {
      title: `s6-cred-task-${tag()}`,
      description: 'S6 credential filing task',
      status: 'todo',
      project: credProj.json.project.id,
    });
    expect(credTask.status).toBe(201);

    const credFiling = await call(mainApi, 'POST', '/delegation/access-requests', {
      kind: 'credential',
      requestedScopes: ['tasks:read', 'skills:write'],
      requestedTransport: 'api',
      relatedTaskId: credTask.json.task.id,
      label: 'S6 requested key',
      reason: 'S6 credential decider view disclosure test on Main',
    });
    expect(credFiling.status).toBe(202);
    const credApprovalId = credFiling.json.approval.id;

    const credDeciderView = await call(adminSession, 'GET', `/approvals/${credApprovalId}`);
    expect(credDeciderView.status).toBe(200);
    assertNoSecretLeak(credDeciderView.rawText, allSecrets);
    const credCtx = credDeciderView.json.decision;
    expect(credCtx.credential.scopeSource).toBe('account-role');
    const liveMcpInCtx = credCtx.credential.liveCredentials.find((c: any) => c.id === mainMcp.credentialId);
    expect(liveMcpInCtx).toMatchObject({
      id: mainMcp.credentialId,
      storedScopes: storedMcpScopes,
      narrowedScopes: expect.arrayContaining(['services:write', 'skills:write']),
      effectiveScopes: withoutSkillsWrite,
      scopeSource: 'account-role',
    });

    // I. Rollout switch off fallback: all surfaces immediately report source: 'credential' and stored minus narrowed
    process.env.RELAYHALL_MAIN_DERIVATION = 'off';
    const meOff = await call(mainAny, 'GET', '/principals/me');
    expect(meOff.status).toBe(200);
    expect(meOff.json.scopes).toEqual(storedAnyScopes);
    expect(meOff.json.authority.source).toBe('credential');
    expect(meOff.json.authority.storedScopes).toEqual(storedAnyScopes);
    expect(meOff.json.authority.narrowedScopes).toEqual(expect.arrayContaining(['services:write', 'skills:write']));

    const whoamiOff = await mcpCall(mainMcp, 'relayhall_principal_whoami', {});
    expect(mcpText(whoamiOff)).toContain(`scopes: ${storedMcpScopes.join(', ')}`);
    expect(mcpText(whoamiOff)).toContain('source: credential, narrowed: skills:write, services:write');
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
  });

  test('d12 audit metadata: principal.owner_control, principal.role.changed, credential.edit, and task.account_disposition record scopeSource and derived scope sets', async () => {
    const adminAcct = await makeAccount('admin', 'aud-admin');
    const adminSession = await loginAs(adminAcct);
    const userAcct = await makeAccount('user', 'aud-user');
    const userSession = await loginAs(userAcct);

    const userMain = await makeConnector(userSession, ['tasks:read', 'principals:read'], 'any', 'aud-main');

    // 1. principal.owner_control audit metadata
    const stepUp1 = await mintStepUpToken(userAcct.id, 'principal.owner_control', userMain.principalId);
    const appointed = await call(userSession, 'POST', `/principals/${userMain.principalId}/owner-control`, {
      enabled: true,
      reason: 'S6 audit check',
      stepUpToken: stepUp1,
    });
    expect(appointed.status).toBe(200);

    const ownerAudit = (
      await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'principal.owner_control' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [userMain.principalId],
      )
    ).rows[0]?.metadata;
    expect(ownerAudit).toBeDefined();
    expect(ownerAudit.scopeSource).toBe('account-role');
    expect(ownerAudit.derivedScopes).toEqual(delegableScopes(scopesForRole('user')));

    // 2. credential.edit audit metadata (lift userMain 'any' credential to every ordinary-Account scope)
    const userBaseScopes: string[] = delegableScopes(scopesForRole('user'));
    const stepUpEdit = await mintStepUpToken(userAcct.id, 'credential.edit', userMain.credentialId);
    const edited = await call(userSession, 'PATCH', `/credentials/${userMain.credentialId}`, {
      scopes: userBaseScopes,
      transport: 'any',
      stepUpToken: stepUpEdit,
      lifetime: { choice: 'keep' },
    });
    expect(edited.status).toBe(200);

    const editAudit = (
      await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'credential.edit' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [userMain.credentialId],
      )
    ).rows[0]?.metadata;
    expect(editAudit).toBeDefined();
    expect(editAudit.scopeSource).toBe('account-role');
    expect(editAudit.derivedScopes).toEqual(userBaseScopes);

    // 3. principal.role.changed audit metadata (admin promotes userAcct from 'user' to 'operator')
    const roleChanged = await call(adminSession, 'POST', `/principals/${userAcct.id}/role`, {
      role: 'operator',
    });
    expect(roleChanged.status).toBe(200);

    const roleAudit = (
      await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'principal.role.changed' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [userAcct.id],
      )
    ).rows[0]?.metadata;
    expect(roleAudit).toBeDefined();
    expect(roleAudit.scopeSource).toBe('account-role');
    expect(roleAudit.beforeDerivedScopes).toEqual(delegableScopes(scopesForRole('user')));
    expect(roleAudit.afterDerivedScopes).toEqual(delegableScopes(scopesForRole('operator')));

    // 4. task.account_disposition audit metadata. Owner ruling E1417 (Q3c option C): an appointed Main
    // Connector no longer creates a completed Task or Subtask (only the human Account Owner does), so the
    // Main's account disposition is exercised through the archive door, which still admits its account
    // control and records the same task.account_disposition row.
    const projRes = await call(userSession, 'POST', '/projects', {
      name: `s6-aud-proj-${tag()}`,
      description: 'S6 audit project',
    });
    expect(projRes.status).toBe(201);
    const projectName = projRes.json.project.name;

    const refusedTitle = `s6-aud-refused-${tag()}`;
    const refused = await call(userMain, 'POST', '/tasks', {
      title: refusedTitle,
      project: projectName,
      status: 'completed',
      subtasks: [{ text: 'done step', status: 'completed' }],
    });
    expect({ status: refused.status, error: refused.json?.error }).toEqual({
      status: 403,
      error: 'Only an independent Verifier identity can create a completed subtask',
    });
    expect((await pool.query('SELECT id FROM tasks WHERE title = $1', [refusedTitle])).rowCount).toBe(0);

    const taskRes = await call(userMain, 'POST', '/tasks', {
      title: `s6-aud-task-${tag()}`,
      project: projectName,
      subtasks: [{ text: 'open step' }],
    });
    expect(taskRes.status).toBe(201);
    const taskId = taskRes.json.task.id;
    const archived = await call(userMain, 'PATCH', `/tasks/${taskId}`, { status: 'archived' });
    expect(archived.status).toBe(200);

    const dispAudit = (
      await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'task.account_disposition' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [taskId],
      )
    ).rows[0]?.metadata;
    expect(dispAudit?.disposition).toBe('archive-or-restore');
    expect(dispAudit).toBeDefined();
    expect(dispAudit.scopeSource).toBe('account-role');
    expect(Array.isArray(dispAudit.derivedScopes)).toBe(true);
    // E755: the key was lifted to the whole user role (a seeded key), so the promotion to operator narrowed
    // what operator adds: the key still holds the user role's set, not the operator's.
    expect(dispAudit.derivedScopes).toEqual(userBaseScopes);
    expect(dispAudit.derivedScopes.filter((s: string) => s.endsWith(':admin'))).toEqual([]);
  });
});
