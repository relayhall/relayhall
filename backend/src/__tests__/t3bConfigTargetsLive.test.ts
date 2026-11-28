/**
 * F2-MAIN T3b Configuration Targets Live Suite (owner ruling E721, ratified
 * design MAIN-DERIVES-REFOLD-DRAFT-2026-11-04-v5.md sha 598c4e75, sections 3.1,
 * 4.4, 7 row T3b, 8.2 and 8.4):
 *
 *   - (M-static) & (M): Migration 185 (`185_main_t3b_config_targets.sql`),
 *     restating all 56 target types from 184 + the 6 new T3b target types
 *     (`appearance.change`, `webhook.change`, `litellm.change`,
 *     `notification.endpoint`, `directory_group.reference`, `profile.definition`)
 *     = 62 target types in full by name in `approvals_target_type_check`
 *     (without double-counting `plugin.capability`, already at index 26).
 *   - (d22-1) `appearance.change` (`R1`–`R4`)
 *   - (d22-2) `webhook.change` (`R5`–`R7`)
 *   - (d22-3) `litellm.change` (`R32`–`R35`)
 *   - (d22-4) `notification.endpoint` (`R46`–`R47`)
 *   - (d22-5) `directory_group.reference` (`R23`–`R24`)
 *   - (d22-6) `profile.definition` (`R25`–`R29`)
 *   - (d22-7) `plugin.capability` administration acts (`PL1`–`PL3`) coexisting
 *             with S8 per-Account capability grants.
 *
 * DESTRUCTIVE: runs against a disposable local PostgreSQL database (`RELAYHALL_TEST_DB_URL`).
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { requireLiveDatabase } from './support/liveSuiteDatabase';
import { identityProviderSwap } from './support/identityProviderSwap';

const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');
const FILE_185 = '185_main_t3b_config_targets.sql';

const EXPECTED_62_TARGET_TYPES = [
  // Original 44 from migrations 158..180:
  'grant.rows', 'grant.edit', 'grant.revoke',
  'credential.scopes', 'credential.issue', 'credential.revoke',
  'identity.create', 'identity.role', 'identity.status',
  'warrant.create', 'warrant.edit', 'warrant.revoke', 'warrant.resume',
  'group.member', 'group.steward', 'group.lifecycle', 'group.ownership_status',
  'profile.assignment',
  'project.owner', 'task.account_owner', 'report.account_owner',
  'project.default_verifier', 'phase.default_verifier',
  'task.roles', 'charter.revision', 'phase.goal', 'task.access', 'phase.access', 'report.visibility',
  'plugin.capability',
  'knowledge.compartment', 'knowledge.shared_writer',
  'knowledge.source_register', 'knowledge.source_certificate',
  'knowledge.repository_attach', 'knowledge.repository_unregister', 'knowledge.repository_erase',
  'knowledge.source_configuration',
  'service.lifecycle', 'knowledge.source_retire',
  'knowledge.repository_register', 'knowledge.repository_update', 'knowledge.repository_detach',
  'blueprint.lifecycle',
  // 5 from migration 182 (T2a):
  'task.archive', 'task.delete', 'phase.delete', 'report.delete', 'task.owner_completion',
  // 2 from migration 183 (T2b):
  'skill.owner', 'knowledge.forge_declaration',
  // 5 from migration 184 (T3a):
  'identity.home_group', 'identity.main_appointment', 'connector.register', 'connector.hold_enrolment', 'connector.hold',
  // 6 from migration 185 (T3b):
  'appearance.change', 'webhook.change', 'litellm.change',
  'notification.endpoint', 'directory_group.reference', 'profile.definition',
] as const;

const T3B_NEW_TARGETS = [
  'appearance.change',
  'webhook.change',
  'litellm.change',
  'notification.endpoint',
  'directory_group.reference',
  'profile.definition',
] as const;

// ═══════════════════════════════════════════════════════════════════════════
// (M-static) Static migration 185 & vocabulary verification
// ═══════════════════════════════════════════════════════════════════════════

describe('(M-static) Migration 185 static file and target vocabulary', () => {
  it('M-static: 185_main_t3b_config_targets.sql is registered in RESERVED and restates all 62 target types in full by name without duplicating plugin.capability', () => {
    const sqlPath = path.join(MIGRATIONS_DIR, FILE_185);
    expect(fs.existsSync(sqlPath)).toBe(true);
    const sql = fs.readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('DROP CONSTRAINT IF EXISTS approvals_target_type_check');
    expect(sql).toContain('ADD CONSTRAINT approvals_target_type_check');

    const blockMatch = sql.match(/target_type\s+IN\s*\(([\s\S]*?)\)\s*\)/i);
    expect(blockMatch).not.toBeNull();
    const quoted = Array.from(blockMatch![1].matchAll(/'([^']+)'/g), (m) => m[1]);
    expect(quoted.length).toBe(62);
    expect(quoted).toEqual([...EXPECTED_62_TARGET_TYPES]);
    expect(quoted.filter((t) => t === 'plugin.capability')).toEqual(['plugin.capability']);

    const reserved = fs.readFileSync(path.join(MIGRATIONS_DIR, 'RESERVED'), 'utf8');
    expect(reserved).toMatch(/^185\s+/m);

    const { T3B_CONFIG_TARGET_TYPES, BUILT_TARGET_TYPES } = require('../utils/changeTargets');
    expect([...T3B_CONFIG_TARGET_TYPES]).toEqual([...T3B_NEW_TARGETS]);
    for (const target of [...T3B_NEW_TARGETS, 'plugin.capability']) {
      expect(BUILT_TARGET_TYPES).toContain(target);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Live DB & Express setup
// ═══════════════════════════════════════════════════════════════════════════

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL || process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const HAS_LIVE_DB = Boolean(process.env.RELAYHALL_TEST_DB_URL) || requireLiveDatabase('t3bConfigTargetsLive', TEST_DB_URL);
if (HAS_LIVE_DB) {
  const parsed = new URL(TEST_DB_URL);
  const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
  const localDisposable =
    ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
  const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME) ||
    (!localDisposable && !ciService)
  ) {
    throw new Error(`t3bConfigTargetsLive refuses the non-disposable database target named "${TEST_DB_NAME}"`);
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
    DOCKER_HOST_ALIAS: '127.0.0.1',
    RELAYHALL_APPROVAL_QUOTA_PENDING: '1000',
    RELAYHALL_APPROVAL_QUOTA_DAILY: '1000',
    LITELLM_MASTER_KEY: 'sk-litellm-master-test-key',
    LITELLM_ADMIN_ALLOW_MUTATIONS: 'true',
  });
}
const describeLive = HAS_LIVE_DB ? describe : describe.skip;

const express = require('express');
const { pool } = require('../db/connection');
const providerSwap = identityProviderSwap({ query: (text: string, params?: unknown[]) => pool.query(text, params) });
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { principalService } = require('../services/PrincipalService');
const { directoryCarriageService } = require('../services/DirectoryCarriageService');
const { PluginLoader } = require('../services/PluginLoader');
const { setPluginLoader } = require('../routes/plugins');
const { setPluginHostLoader } = require('../routes/pluginHost');
const { setPluginAccessLoader } = require('../services/PluginAccessEntries');

jest.setTimeout(240_000);

const REASON = 'T3b configuration target drill: governance change requested for deployment config.';
const tag = (): string => crypto.randomBytes(4).toString('hex');
const parseJson = (v: unknown): any => (typeof v === 'string' ? JSON.parse(v) : v);

interface Caller {
  label: string;
  principalId: string;
  handle: string;
  headers: Record<string, string>;
}
interface Bearer extends Caller {
  credentialId: string;
}
interface Answer {
  status: number;
  json: any;
  text: string;
}

let server: http.Server;
let origin: string;
let litellmServer: http.Server;
let pluginUpstream: http.Server;
let pluginDir: string;
let pluginLoader: any;

const PLUGIN_NAME = `t3b-plugin-${tag()}`;

let ROOT: Caller;
let ADMIN2: Caller;
let OPERATOR: Caller;
let USER: Caller;
let OTHER_USER: Caller;
let ADMIN_BEARER: Bearer;
let USER_BEARER: Bearer;

async function call(
  who: Caller,
  method: string,
  routePath: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Connection: 'close',
      ...who.headers,
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

async function makeHuman(role: string, label: string): Promise<{ id: string; handle: string }> {
  const handle = `t3b-${label}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
    [handle, `T3b ${label}`, role],
  );
  return { id: String(res.rows[0].id), handle };
}

async function person(label: string, role: string): Promise<Caller> {
  const created = await makeHuman(role, label);
  const minted = await loginSessionService.mint({ principalId: created.id });
  return {
    label,
    principalId: created.id,
    handle: created.handle,
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` },
  };
}

async function connectorOf(ownerId: string, scopes: string[], label = 'conn'): Promise<Bearer> {
  const handle = `t3b-${label}-${tag()}`;
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'T3b test connector', $3::jsonb) RETURNING id`,
    [handle, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const id = String(created.rows[0].id);
  await pool.query(
    `INSERT INTO services (slug, name, description, kind, runtime_mode, status, principal_id)
     VALUES ($1, $1, 'T3b test connector service', 'connector', 'direct', 'published', $2)`,
    [handle, id],
  );
  const issued = await principalService.issueCredential(
    {
      principalId: id,
      scopes,
      label: `t3b-cred-${tag()}`,
      transport: 'any',
    },
    { handle: 't3b-suite', authMethod: 'system' as const },
  );
  return {
    label,
    principalId: id,
    handle,
    credentialId: String(issued.credentialId),
    headers: { Authorization: `Bearer ${issued.fullKey}` },
  };
}

function stripRefusalHintMeta(body: Record<string, unknown>): Record<string, unknown> {
  const { door: _d, mcp: _m, cli: _c, fields: _f, hint: _h, ...rest } = body;
  return rest;
}

async function fileSession(who: Caller, body: Record<string, unknown>): Promise<Answer> {
  return call(who, 'POST', '/approvals/requests', {
    kind: 'change',
    reason: REASON,
    ...stripRefusalHintMeta(body),
  });
}

async function fileBearer(who: Bearer, body: Record<string, unknown>): Promise<Answer> {
  return call(who, 'POST', '/delegation/access-requests', {
    kind: 'change',
    reason: REASON,
    ...stripRefusalHintMeta(body),
  });
}

async function decide(
  decider: Caller,
  approvalId: string,
  decision: 'approve' | 'deny' = 'approve',
  body: Record<string, unknown> = {},
): Promise<Answer & { tokenId: string }> {
  const stepUp = await stepUpService.mint(decider.principalId, 'approval.decide', approvalId, 'password');
  const ans = await call(decider, 'POST', `/approvals/${approvalId}/${decision}`, {
    stepUpToken: stepUp.token,
    ...body,
  });
  return { ...ans, tokenId: stepUp.tokenId };
}

async function approvalRow(id: string): Promise<any> {
  return (await pool.query('SELECT * FROM approvals WHERE id = $1', [id])).rows[0];
}

/**
 * RF-1 (design section 8.3: an approval never does what its decider could not
 * do directly). The `operator` role is an administrator WITHOUT the root
 * sentinel, and these doors are the root sentinel's: the operator is refused
 * the direct door AND the approval of the same act, which stays pending.
 */
async function expectOperatorRefusedBothDoors(
  direct: { method: string; path: string; body?: unknown },
  approvalId: string,
): Promise<void> {
  const viaDoor = await call(OPERATOR, direct.method, direct.path, direct.body);
  expect([403, 404]).toContain(viaDoor.status);
  const viaApproval = await decide(OPERATOR, approvalId);
  expect([viaApproval.status, viaApproval.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
  expect((await approvalRow(approvalId)).status).toBe('pending');
}

describeLive("T3b Configuration Targets Live Suite", () => {
beforeAll(async () => {
  // Start mock LiteLLM admin server (always close keep-alive sockets on response)
  litellmServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsedBody: any = {};
      try {
        parsedBody = raw ? JSON.parse(raw) : {};
      } catch {
        parsedBody = {};
      }
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Connection', 'close');
      if (req.method === 'POST' && req.url === '/model/new') {
        res.end(
          JSON.stringify({
            model_id: `model-${tag()}`,
            model_name: parsedBody.model_name,
            litellm_params: parsedBody.litellm_params,
            model_info: parsedBody.model_info,
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/model/delete') {
        res.end(JSON.stringify({ status: 'deleted', id: parsedBody.id }));
        return;
      }
      if (req.method === 'POST' && req.url === '/key/generate') {
        res.end(
          JSON.stringify({
            key: `sk-litellm-generated-${tag()}`,
            key_alias: parsedBody.key_alias ?? 'alias',
            token_id: `tok-${tag()}`,
            max_budget: parsedBody.max_budget ?? 10,
            models: parsedBody.models ?? [],
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/key/delete') {
        res.end(JSON.stringify({ deleted_keys: parsedBody.keys ?? parsedBody.key_aliases ?? [] }));
        return;
      }
      res.end(JSON.stringify({ data: [] }));
    });
  });
  await new Promise<void>((resolve) => litellmServer.listen(0, '127.0.0.1', resolve));
  const litellmPort = (litellmServer.address() as { port: number }).port;
  process.env.LITELLM_ADMIN_API_URL = `http://127.0.0.1:${litellmPort}`;

  // Start mock plugin upstream & initialize v1 plugin with settings schema
  pluginUpstream = http.createServer((req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url === '/health') {
      res.end('ok');
      return;
    }
    res.end('ok');
  });
  await new Promise<void>((resolve) => pluginUpstream.listen(0, '127.0.0.1', resolve));
  const pluginPort = (pluginUpstream.address() as { port: number }).port;

  pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3b-plugin-'));
  const pSource = path.join(pluginDir, PLUGIN_NAME);
  fs.mkdirSync(pSource, { recursive: true });
  const keyEnvName = `T3B_PLUGIN_KEY_${PLUGIN_NAME.toUpperCase().replace(/-/g, '_')}`;
  process.env[keyEnvName] = `t3b-plugin-secret-key-${tag()}-0123456789abcdef`;
  const pluginManifest = {
    schema_version: 'rh.plugin/1',
    name: PLUGIN_NAME,
    version: '1.0.0',
    description: 'T3b test v1 plugin',
    docker: { image: 'fixture:1', ports: {}, network_mode: 'host' },
    api: {
      base_path: `/plugins/${PLUGIN_NAME}`,
      internal_port: pluginPort,
      health: '/health',
      allow: [
        { path: '/', methods: ['GET', 'HEAD'], capability: 'view' },
        { path: '/run', methods: ['POST'], match: 'exact', capability: 'generate' },
      ],
    },
    ui: {
      enabled: true,
      sidebar: [{ label: 'T3b Plugin', icon: 'circle', path: `/plugins/${PLUGIN_NAME}` }],
      settings_schema: [
        {
          key: 'max-retries',
          label: 'Max Retries',
          type: 'integer',
          scope: 'deployment',
          default: 3,
          min: 1,
          max: 10,
        },
        {
          key: 'endpoint-label',
          label: 'Endpoint Label',
          type: 'string',
          scope: 'account_overridable',
          default: 'default-ep',
          max_length: 80,
        },
      ],
    },
    relayhall: { api_version: 1, trust: 'installed', capabilities: [] },
  };
  fs.writeFileSync(path.join(pSource, 'plugin.json'), JSON.stringify(pluginManifest));
  fs.writeFileSync(
    path.join(pluginDir, 'relayhall.plugins.json'),
    JSON.stringify({
      plugins: [
        {
          name: PLUGIN_NAME,
          source: pSource,
          enabled: true,
          access: { default: ['view'], accounts: {}, assertion_key_env: keyEnvName },
        },
      ],
    }),
  );
  pluginLoader = new PluginLoader(path.join(pluginDir, 'relayhall.plugins.json'), 3_600_000);
  const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await pluginLoader.initialize();
  } finally {
    errSpy.mockRestore();
    warnSpy.mockRestore();
  }
  setPluginLoader(pluginLoader);
  setPluginHostLoader(pluginLoader);
  setPluginAccessLoader(pluginLoader);

  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  ROOT = await person('root', 'admin');
  ADMIN2 = await person('admin2', 'admin');
  OPERATOR = await person('operator', 'operator');
  USER = await person('user', 'editor');
  OTHER_USER = await person('other-user', 'editor');

  ADMIN_BEARER = await connectorOf(
    ROOT.principalId,
    [
      'principals:read',
      'principals:write',
      'services:read',
      'services:write',
      'tasks:read',
      'tasks:write',
      'projects:read',
      'projects:write',
    ],
    'admin-bearer',
  );
  USER_BEARER = await connectorOf(
    USER.principalId,
    ['principals:read', 'principals:write', 'services:read', 'services:write'],
    'user-bearer',
  );
});

afterAll(async () => {
  await providerSwap.restore().catch(() => undefined);
  pluginLoader?.stop();
  for (const s of [server, litellmServer, pluginUpstream]) {
    if (s) {
      (s as any).closeAllConnections?.();
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }
  if (pluginDir) fs.rmSync(pluginDir, { recursive: true, force: true });
  await pool.end();
});

// ═══════════════════════════════════════════════════════════════════════════
// (M) Live PostgreSQL constraint checks for migration 185
// ═══════════════════════════════════════════════════════════════════════════

describe('(M) Live PostgreSQL constraint checks for migration 185', () => {
  it('M185-1: pg_get_constraintdef on approvals_target_type_check contains all 62 target types', async () => {
    const res = await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'approvals'::regclass
          AND conname = 'approvals_target_type_check'`,
    );
    expect(res.rows.length).toBe(1);
    const def = String(res.rows[0].def);
    for (const targetType of EXPECTED_62_TARGET_TYPES) {
      expect(def).toContain(`'${targetType}'`);
    }
  });

  it('M185-2: direct SQL INSERT into approvals succeeds inside a rolled-back transaction for all 6 new T3b target types and plugin.capability', async () => {
    const client = await pool.connect();
    try {
      for (const targetType of [...T3B_NEW_TARGETS, 'plugin.capability']) {
        await client.query('BEGIN');
        const ins = await client.query(
          `INSERT INTO approvals (
             kind, status, requester_principal_id, session_evidence,
             requested_scopes, requested_rules, reason, pending_expires_at,
             target_type, target_id, change_spec
           ) VALUES (
             'change', 'pending', $1, '{"door":"request","authMethod":"session","standing":"root"}'::jsonb,
             '[]'::jsonb, '[]'::jsonb, $2, NOW() + INTERVAL '7 days',
             $3, 'test-target-id', $4::jsonb
           ) RETURNING id, target_type`,
          [
            ROOT.principalId,
            REASON,
            targetType,
            JSON.stringify({ type: targetType, before: {}, requested: { operation: 'test' } }),
          ],
        );
        expect(ins.rows[0].target_type).toBe(targetType);
        await client.query('ROLLBACK');
      }
    } finally {
      client.release();
    }
  });

  it('M185-3: direct SQL INSERT with an unknown target_type or NULL target_type on kind=change is rejected by PostgreSQL CHECK (23514)', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await expect(
        client.query(
          `INSERT INTO approvals (
             kind, status, requester_principal_id, session_evidence,
             requested_scopes, requested_rules, reason, pending_expires_at,
             target_type, target_id, change_spec
           ) VALUES (
             'change', 'pending', $1, '{"door":"request","authMethod":"session","standing":"root"}'::jsonb,
             '[]'::jsonb, '[]'::jsonb, $2, NOW() + INTERVAL '7 days',
             'unknown.t3b_target', 'test-target-id', '{"type":"unknown.t3b_target","before":{},"requested":{}}'::jsonb
           )`,
          [ROOT.principalId, REASON],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await client.query('ROLLBACK');

      await client.query('BEGIN');
      await expect(
        client.query(
          `INSERT INTO approvals (
             kind, status, requester_principal_id, session_evidence,
             requested_scopes, requested_rules, reason, pending_expires_at,
             target_type, target_id, change_spec
           ) VALUES (
             'change', 'pending', $1, '{"door":"request","authMethod":"session","standing":"root"}'::jsonb,
             '[]'::jsonb, '[]'::jsonb, $2, NOW() + INTERVAL '7 days',
             NULL, 'test-target-id', '{"before":{},"requested":{}}'::jsonb
           )`,
          [ROOT.principalId, REASON],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// (d22-1) appearance.change (R1–R4)
// ═══════════════════════════════════════════════════════════════════════════

describe('(d22-1) appearance.change (R1–R4)', () => {
  it('d22-1a: bearer calls to R1..R4 return 403 with top-level actId and file hint that files directly on POST /delegation/access-requests', async () => {
    const r1 = await call(ADMIN_BEARER, 'PUT', '/appearance', {
      displayName: 'RelayHall T3b Test',
      loginSubtitle: 'Governed by T3b',
    });
    expect(r1.status).toBe(403);
    expect(r1.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R1',
      file: {
        targetType: 'appearance.change',
        targetId: 'singleton',
        change: {
          operation: 'save',
          displayName: 'RelayHall T3b Test',
          loginSubtitle: 'Governed by T3b',
        },
      },
    });
    const f1 = await fileBearer(ADMIN_BEARER, r1.json.file);
    expect(f1.status).toBe(202);
    await call(ADMIN_BEARER, 'POST', `/delegation/access-requests/${f1.json.approval.id}/withdraw`, {});

    const r2 = await call(ADMIN_BEARER, 'POST', '/appearance/reset', {});
    expect(r2.status).toBe(403);
    expect(r2.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R2',
      file: {
        targetType: 'appearance.change',
        targetId: 'singleton',
        change: { operation: 'reset' },
      },
    });
    const f2 = await fileBearer(ADMIN_BEARER, r2.json.file);
    expect(f2.status).toBe(202);
    await call(ADMIN_BEARER, 'POST', `/delegation/access-requests/${f2.json.approval.id}/withdraw`, {});

    // Ensure at least version 1 exists by saving once via request+approve first
    const setupSave = await fileSession(OPERATOR, {
      targetType: 'appearance.change',
      targetId: 'singleton',
      change: { operation: 'save', displayName: 'Initial Name' },
    });
    expect(setupSave.status).toBe(202);
    const setupDecide = await decide(ROOT, setupSave.json.approval.id);
    expect(setupDecide.status).toBe(200);

    const r3 = await call(ADMIN_BEARER, 'POST', '/appearance/versions/1/revert', {});
    expect(r3.status).toBe(403);
    expect(r3.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R3',
      file: {
        targetType: 'appearance.change',
        targetId: 'singleton',
        change: { operation: 'revert', versionNo: 1 },
      },
    });
    const f3 = await fileBearer(ADMIN_BEARER, r3.json.file);
    expect(f3.status).toBe(202);
    await call(ADMIN_BEARER, 'POST', `/delegation/access-requests/${f3.json.approval.id}/withdraw`, {});

    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const r4 = await call(ADMIN_BEARER, 'POST', '/appearance/assets/logo', {
      assetBase64: pngB64,
    });
    expect(r4.status).toBe(403);
    expect(r4.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R4',
      file: {
        targetType: 'appearance.change',
        targetId: 'logo',
        change: {
          operation: 'asset',
          kind: 'logo',
          assetBase64: pngB64,
        },
      },
    });
    const f4 = await fileBearer(ADMIN_BEARER, r4.json.file);
    expect([f4.status, f4.json?.code]).toEqual([202, undefined]);
    await call(ADMIN_BEARER, 'POST', `/delegation/access-requests/${f4.json.approval.id}/withdraw`, {});
  });

  it('d22-1b: standing, grantee refusal, secret refusal, full apply lifecycle (save, reset, revert), audit decisionLedger, and stale check', async () => {
    // Ordinary user refused
    const uRef = await fileSession(USER, {
      targetType: 'appearance.change',
      targetId: 'singleton',
      change: { operation: 'save', displayName: 'Nope' },
    });
    expect([uRef.status, uRef.json.code]).toEqual([403, 'REQUEST_STANDING_NONE']);

    // Grantee refused
    const gRef = await fileSession(OPERATOR, {
      targetType: 'appearance.change',
      targetId: 'singleton',
      granteePrincipalId: USER.principalId,
      change: { operation: 'save', displayName: 'Nope' },
    });
    expect([gRef.status, gRef.json.code]).toEqual([422, 'GRANTEE_NOT_ADMISSIBLE']);

    // Secret field refused
    const sRef = await fileSession(OPERATOR, {
      targetType: 'appearance.change',
      targetId: 'singleton',
      change: { operation: 'save', displayName: 'Nope', secret: 'shh' },
    });
    expect([sRef.status, sRef.json.code]).toEqual([422, 'SECRET_VALUE_REFUSED']);

    // Save + approve
    const saveReq = await fileSession(OPERATOR, {
      targetType: 'appearance.change',
      targetId: 'singleton',
      change: { operation: 'save', displayName: 'RelayHall Governed Brand', loginSubtitle: 'Edition 1' },
    });
    expect(saveReq.status).toBe(202);
    const saveId = String(saveReq.json.approval.id);
    const storedRow = await approvalRow(saveId);
    expect([storedRow.grantee_type, storedRow.grantee_principal_id]).toEqual([null, null]);

    const decidedSave = await decide(ROOT, saveId);
    expect(decidedSave.status).toBe(200);
    const settingsAfterSave = (
      await pool.query('SELECT display_name, login_subtitle FROM appearances WHERE singleton = TRUE')
    ).rows[0];
    expect(settingsAfterSave.display_name).toBe('RelayHall Governed Brand');
    expect(settingsAfterSave.login_subtitle).toBe('Edition 1');

    const saveAudit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'appearance.save' AND metadata->'decisionLedger'->>'approvalId' = $1`,
      [saveId],
    );
    expect(saveAudit.rows.length).toBe(1);
    expect(parseJson(saveAudit.rows[0].metadata).decisionLedger).toMatchObject({
      approvalId: saveId,
      targetType: 'appearance.change',
    });

    // Stale check: file a reset, then advance appearances before deciding
    const staleReq = await fileSession(OPERATOR, {
      targetType: 'appearance.change',
      targetId: 'singleton',
      change: { operation: 'reset' },
    });
    expect(staleReq.status).toBe(202);
    const staleId = String(staleReq.json.approval.id);

    // Advance overrides via another request
    const bumpReq = await fileSession(ROOT, {
      targetType: 'appearance.change',
      targetId: 'singleton',
      change: { operation: 'save', displayName: 'RelayHall Bumped Brand' },
    });
    expect((await decide(ADMIN2, bumpReq.json.approval.id)).status).toBe(200);

    const staleDecide = await decide(ROOT, staleId);
    expect([staleDecide.status, staleDecide.json.code]).toEqual([409, 'EDIT_STALE']);
    const lapsedRow = await approvalRow(staleId);
    expect([lapsedRow.status, lapsedRow.lapse_reason]).toEqual(['lapsed', 'TARGET_CHANGED']);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// (d22-2) webhook.change (R5–R7)
// ═══════════════════════════════════════════════════════════════════════════

describe('(d22-2) webhook.change (R5–R7)', () => {
  it('d22-2a: bearer calls to R5..R7 return 403 with top-level file hint and file cleanly; create/update/delete apply in transaction with decisionLedger', async () => {
    const r5 = await call(ADMIN_BEARER, 'POST', '/webhooks', {
      events: ['task.created', 'task.updated'],
      description: 'T3b test webhook',
      active: true,
      subscriberPrincipalId: ADMIN_BEARER.principalId,
      subscriberCredentialId: ADMIN_BEARER.credentialId,
    });
    expect(r5.status).toBe(403);
    expect(r5.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R5',
      file: {
        targetType: 'webhook.change',
        targetId: ADMIN_BEARER.principalId,
        change: {
          operation: 'create',
          events: ['task.created', 'task.updated'],
          description: 'T3b test webhook',
          active: true,
          subscriberPrincipalId: ADMIN_BEARER.principalId,
          subscriberCredentialId: ADMIN_BEARER.credentialId,
        },
      },
    });

    // Secret field refused on webhook.change
    const secretWebhook = await fileBearer(ADMIN_BEARER, {
      targetType: 'webhook.change',
      targetId: 'new',
      change: {
        operation: 'create',
        events: ['task.created'],
        active: false,
        secret: 'raw-secret-not-allowed',
      },
    });
    expect([secretWebhook.status, secretWebhook.json.code]).toEqual([422, 'SECRET_VALUE_REFUSED']);

    // Ordinary user refused
    const userWebhook = await fileSession(USER, r5.json.file);
    expect([userWebhook.status, userWebhook.json.code]).toEqual([403, 'REQUEST_STANDING_NONE']);

    // File R5 via r5.json.file
    const f5 = await fileBearer(ADMIN_BEARER, r5.json.file);
    expect(f5.status).toBe(202);
    const createId = String(f5.json.approval.id);
    await expectOperatorRefusedBothDoors({ method: 'POST', path: '/webhooks', body: { events: ['task.created'], description: 'T3b operator direct' } }, createId);
    const d5 = await decide(ADMIN2, createId);
    expect(d5.status).toBe(200);

    const createdRow = await approvalRow(createId);
    const webhookId = String(parseJson(createdRow.applied_effect)?.webhook?.id);
    expect(webhookId).toMatch(/^[0-9a-f-]{36}$/i);

    const subDb = (await pool.query('SELECT * FROM webhooks WHERE id = $1', [webhookId])).rows[0];
    expect(subDb.description).toBe('T3b test webhook');
    expect(subDb.active).toBe(true);

    const createAudit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'subscription.create' AND resource_id = $1`,
      [webhookId],
    );
    expect(createAudit.rows.length).toBe(1);
    expect(parseJson(createAudit.rows[0].metadata).decisionLedger).toMatchObject({
      approvalId: createId,
      targetType: 'webhook.change',
    });

    // R6: PATCH /webhooks/:id
    const r6 = await call(ADMIN_BEARER, 'PATCH', `/webhooks/${webhookId}`, {
      active: false,
      description: 'Paused webhook',
    });
    expect(r6.status).toBe(403);
    expect(r6.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R6',
      file: {
        targetType: 'webhook.change',
        targetId: webhookId,
        change: {
          operation: 'update',
          active: false,
          description: 'Paused webhook',
        },
      },
    });
    const f6 = await fileBearer(ADMIN_BEARER, r6.json.file);
    expect(f6.status).toBe(202);
    const updateId = String(f6.json.approval.id);
    expect((await decide(ROOT, updateId)).status).toBe(200);

    const updatedSub = (await pool.query('SELECT active, description FROM webhooks WHERE id = $1', [webhookId])).rows[0];
    expect([updatedSub.active, updatedSub.description]).toEqual([false, 'Paused webhook']);

    // R7: DELETE /webhooks/:id
    const r7 = await call(ADMIN_BEARER, 'DELETE', `/webhooks/${webhookId}`);
    expect(r7.status).toBe(403);
    expect(r7.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R7',
      file: {
        targetType: 'webhook.change',
        targetId: webhookId,
        change: { operation: 'delete' },
      },
    });
    const f7 = await fileBearer(ADMIN_BEARER, r7.json.file);
    expect(f7.status).toBe(202);
    const deleteId = String(f7.json.approval.id);
    expect((await decide(ROOT, deleteId)).status).toBe(200);

    const afterDelete = await pool.query('SELECT id FROM webhooks WHERE id = $1', [webhookId]);
    expect(afterDelete.rows).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// (d22-3) litellm.change (R32–R35)
// ═══════════════════════════════════════════════════════════════════════════

describe('(d22-3) litellm.change (R32–R35)', () => {
  it('d22-3a: bearer calls to R32..R35 return 403 with top-level file hint and file cleanly; model & key create/delete apply and record decisionLedger', async () => {
    // R32: POST /litellm/models
    const r32 = await call(ADMIN_BEARER, 'POST', '/litellm/models', {
      modelName: 'gpt-4o-t3b',
      providerModel: 'openai/gpt-4o',
      apiKeyEnv: 'OPENAI_API_KEY',
      mode: 'chat',
    });
    expect(r32.status).toBe(403);
    expect(r32.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R32',
      file: {
        targetType: 'litellm.change',
        targetId: 'gpt-4o-t3b',
        change: {
          operation: 'model.create',
          modelName: 'gpt-4o-t3b',
          providerModel: 'openai/gpt-4o',
          apiKeyEnv: 'OPENAI_API_KEY',
          mode: 'chat',
        },
      },
    });

    // Raw apiKey refused
    const rawKeyRef = await fileBearer(ADMIN_BEARER, {
      targetType: 'litellm.change',
      targetId: 'gpt-4o-t3b',
      change: {
        operation: 'model.create',
        modelName: 'gpt-4o-t3b',
        providerModel: 'openai/gpt-4o',
        apiKey: 'sk-raw-secret',
      },
    });
    expect([rawKeyRef.status, rawKeyRef.json.code]).toEqual([422, 'SECRET_VALUE_REFUSED']);

    const f32 = await fileBearer(ADMIN_BEARER, r32.json.file);
    expect(f32.status).toBe(202);
    const id32 = String(f32.json.approval.id);
    expect((await decide(ROOT, id32)).status).toBe(200);
    const audit32 = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'litellm.model.create' AND metadata->'decisionLedger'->>'approvalId' = $1`,
      [id32],
    );
    expect(audit32.rows.length).toBe(1);

    // R33: DELETE /litellm/models/:id
    const r33 = await call(ADMIN_BEARER, 'DELETE', '/litellm/models/model-id-123');
    expect(r33.status).toBe(403);
    expect(r33.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R33',
      file: {
        targetType: 'litellm.change',
        targetId: 'model-id-123',
        change: { operation: 'model.delete', id: 'model-id-123' },
      },
    });
    const f33 = await fileBearer(ADMIN_BEARER, r33.json.file);
    expect(f33.status).toBe(202);
    await expectOperatorRefusedBothDoors({ method: 'DELETE', path: '/litellm/models/model-id-123' }, String(f33.json.approval.id));
    expect((await decide(ADMIN2, f33.json.approval.id)).status).toBe(200);

    // R34: POST /litellm/keys
    const r34 = await call(ADMIN_BEARER, 'POST', '/litellm/keys', {
      name: 't3b-budget-key',
      agentId: 'agent-t3b',
      models: ['gpt-4o-t3b'],
      maxBudget: 25,
      budgetDuration: '30d',
    });
    expect(r34.status).toBe(403);
    expect(r34.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R34',
      file: {
        targetType: 'litellm.change',
        targetId: 't3b-budget-key',
        change: {
          operation: 'key.generate',
          name: 't3b-budget-key',
          agentId: 'agent-t3b',
          models: ['gpt-4o-t3b'],
          maxBudget: 25,
          budgetDuration: '30d',
        },
      },
    });
    const f34 = await fileBearer(ADMIN_BEARER, r34.json.file);
    expect([f34.status, f34.json?.code]).toEqual([202, undefined]);
    const id34 = String(f34.json.approval.id);
    expect((await decide(ROOT, id34)).status).toBe(200);
    const row34 = await approvalRow(id34);
    expect(JSON.stringify(row34.applied_effect)).not.toContain('sk-litellm-generated');

    // R35: DELETE /litellm/keys/:id
    const r35 = await call(ADMIN_BEARER, 'DELETE', '/litellm/keys/tok-budget-123');
    expect(r35.status).toBe(403);
    expect(r35.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R35',
      file: {
        targetType: 'litellm.change',
        targetId: 'tok-budget-123',
        change: { operation: 'key.delete', id: 'tok-budget-123' },
      },
    });
    const f35 = await fileBearer(ADMIN_BEARER, r35.json.file);
    expect(f35.status).toBe(202);
    expect((await decide(ROOT, f35.json.approval.id)).status).toBe(200);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// (d22-4) notification.endpoint (R46–R47)
// ═══════════════════════════════════════════════════════════════════════════

describe('(d22-4) notification.endpoint (R46–R47)', () => {
  it('d22-4a: bearer calls to R46..R47 return 403 with top-level file hint; ordinary user files for own Account only and cannot decide; admin/root decides', async () => {
    const r46 = await call(USER_BEARER, 'PUT', '/notification-endpoints', {
      principalId: USER.principalId,
      kind: 'email',
      target: 'user-t3b@example.com',
      enabled: true,
    });
    expect(r46.status).toBe(403);
    expect(r46.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R46',
      file: {
        targetType: 'notification.endpoint',
        targetId: USER.principalId,
        change: {
          operation: 'upsert',
          principalId: USER.principalId,
          kind: 'email',
          target: 'user-t3b@example.com',
          enabled: true,
        },
      },
    });

    // Ordinary user refused when filing for another Account
    const otherRef = await fileBearer(USER_BEARER, {
      targetType: 'notification.endpoint',
      targetId: OTHER_USER.principalId,
      change: {
        operation: 'upsert',
        principalId: OTHER_USER.principalId,
        kind: 'email',
        target: 'other@example.com',
        enabled: true,
      },
    });
    expect([otherRef.status, otherRef.json.code]).toEqual([403, 'REQUEST_STANDING_NONE']);

    // Ordinary user files for own Account via r46.json.file
    const f46 = await fileBearer(USER_BEARER, r46.json.file);
    expect(f46.status).toBe(202);
    const upsertId = String(f46.json.approval.id);

    // Ordinary user cannot decide
    const selfDecide = await decide(USER, upsertId);
    expect(selfDecide.status).toBe(403);

    // RF-1: an administrator who is not root is refused both doors; a root session decides.
    await expectOperatorRefusedBothDoors({ method: 'PUT', path: '/notification-endpoints', body: { principalId: USER.principalId, kind: 'email', target: 'op-direct@example.com', enabled: true } }, upsertId);
    const adminDecide = await decide(ADMIN2, upsertId);
    expect(adminDecide.status).toBe(200);

    const epRow = (
      await pool.query('SELECT id, target, enabled FROM notification_endpoints WHERE principal_id = $1 AND kind = $2', [
        USER.principalId,
        'email',
      ])
    ).rows[0];
    expect(epRow.target).toBe('user-t3b@example.com');
    expect(epRow.enabled).toBe(true);
    const endpointId = String(epRow.id);

    const upsertAudit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'notification_endpoint.set' AND metadata->>'endpointId' = $1`,
      [endpointId],
    );
    expect(upsertAudit.rows.length).toBe(1);
    expect(parseJson(upsertAudit.rows[0].metadata).decisionLedger).toMatchObject({
      approvalId: upsertId,
      targetType: 'notification.endpoint',
    });

    // R47: DELETE /notification-endpoints/:id
    const r47 = await call(USER_BEARER, 'DELETE', `/notification-endpoints/${endpointId}`);
    expect(r47.status).toBe(403);
    expect(r47.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R47',
      file: {
        targetType: 'notification.endpoint',
        targetId: endpointId,
        change: { operation: 'delete' },
      },
    });
    const f47 = await fileBearer(USER_BEARER, r47.json.file);
    expect(f47.status).toBe(202);
    const deleteId = String(f47.json.approval.id);
    expect((await decide(ROOT, deleteId)).status).toBe(200);

    const afterDel = await pool.query('SELECT id FROM notification_endpoints WHERE id = $1', [endpointId]);
    expect(afterDel.rows).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// (d22-5) directory_group.reference (R23–R24)
// ═══════════════════════════════════════════════════════════════════════════

describe('(d22-5) directory_group.reference (R23–R24)', () => {
  it('d22-5a: bearer calls to R23..R24 return 403 with top-level file hint and file cleanly; use binds a new Group and delete removes an unbound reference', async () => {
    // Seed an identity provider and two unbound references via DirectoryCarriageService
    const idpTag = tag();
    await providerSwap.disableActive();
    const idpRes = await pool.query(
      `INSERT INTO identity_providers (
         name, status, issuer, discovery_url, client_id, subject_immutable, group_binding_mode, groups_claim
       ) VALUES ($1, 'active', $2, $3, 't3b-client', true, 'claim', 'groups') RETURNING id`,
      [
        `t3b-idp-${idpTag}`,
        `https://idp.example.com/${idpTag}`,
        `https://idp.example.com/${idpTag}/.well-known/openid-configuration`,
      ],
    );
    const idpId = String(idpRes.rows[0].id);
    providerSwap.own(idpId);

    const sysActor = { handle: 'system', principalId: null, authMethod: 'system' as const };
    const refToBind = await directoryCarriageService.recordReference(idpId, 'ext-eng-t3b', sysActor, {
      displayName: `T3b Eng ${tag()}`,
    });
    await directoryCarriageService.applyAccountCarriage(
      idpId,
      USER.principalId,
      ['ext-eng-t3b'],
      'claim',
      sysActor,
    );
    const refToDelete = await directoryCarriageService.recordReference(idpId, 'ext-ops-t3b', sysActor, {
      displayName: `T3b Ops ${tag()}`,
    });

    // listReferences takes the scope only: the catalogue is every provider's, so the provider is picked here.
    const refs = (await directoryCarriageService.listReferences({ rootSession: true })).filter((ref: any) => ref.identityProviderId === idpId);
    expect(refs.length).toBe(2);

    // R23: POST /directory-group-references/:id/use
    const groupName = `t3b-bound-group-${tag()}`;
    const r23 = await call(ADMIN_BEARER, 'POST', `/directory-group-references/${refToBind.id}/use`, {
      name: groupName,
      description: 'Bound via T3b change request',
    });
    expect(r23.status).toBe(403);
    expect(r23.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R23',
      file: {
        targetType: 'directory_group.reference',
        targetId: refToBind.id,
        change: {
          operation: 'use',
          name: groupName,
          description: 'Bound via T3b change request',
        },
      },
    });

    const f23 = await fileBearer(ADMIN_BEARER, r23.json.file);
    expect(f23.status).toBe(202);
    const bindId = String(f23.json.approval.id);
    expect((await decide(ROOT, bindId)).status).toBe(200);

    const boundAfter = await directoryCarriageService.getReference(refToBind.id, { rootSession: true });
    expect(boundAfter?.boundGroupName).toBe(groupName);
    expect(boundAfter?.boundGroupId).toBeTruthy();

    const bindAudit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'directory_group_reference.bind' AND resource_id = $1`,
      [refToBind.id],
    );
    expect(bindAudit.rows.length).toBe(1);
    expect(parseJson(bindAudit.rows[0].metadata).decisionLedger).toMatchObject({
      approvalId: bindId,
      targetType: 'directory_group.reference',
    });

    // R24: DELETE /directory-group-references/:id
    const r24 = await call(ADMIN_BEARER, 'DELETE', `/directory-group-references/${refToDelete.id}`);
    expect(r24.status).toBe(403);
    expect(r24.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R24',
      file: {
        targetType: 'directory_group.reference',
        targetId: refToDelete.id,
        change: { operation: 'delete' },
      },
    });
    const f24 = await fileBearer(ADMIN_BEARER, r24.json.file);
    expect(f24.status).toBe(202);
    const delId = String(f24.json.approval.id);
    expect((await decide(OPERATOR, delId)).status).toBe(403);
    expect((await decide(ADMIN2, delId)).status).toBe(200);

    const deletedAfter = await directoryCarriageService.getReference(refToDelete.id, { rootSession: true });
    expect(deletedAfter).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// (d22-6) profile.definition (R25–R29)
// ═══════════════════════════════════════════════════════════════════════════

describe('(d22-6) profile.definition (R25–R29)', () => {
  it('d22-6a: bearer calls to R25..R29 return 403 with top-level file hint and file cleanly; create, update, version.create, publish, and delete apply in transaction', async () => {
    const profileName = `t3b-profile-${tag()}`;
    const r25 = await call(ADMIN_BEARER, 'POST', '/access-profiles', {
      name: profileName,
      description: 'Initial T3b profile description',
    });
    expect(r25.status).toBe(403);
    expect(r25.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R25',
      file: {
        targetType: 'profile.definition',
        targetId: profileName,
        change: {
          operation: 'create',
          name: profileName,
          description: 'Initial T3b profile description',
        },
      },
    });

    const f25 = await fileBearer(ADMIN_BEARER, r25.json.file);
    expect(f25.status).toBe(202);
    const id25 = String(f25.json.approval.id);
    expect((await decide(ROOT, id25)).status).toBe(200);
    const row25 = await approvalRow(id25);
    const profileId = String(parseJson(row25.applied_effect)?.profile?.id);
    expect(profileId).toMatch(/^[0-9a-f-]{36}$/i);

    // R26: PATCH /access-profiles/:id
    const updatedName = `${profileName}-renamed`;
    const r26 = await call(ADMIN_BEARER, 'PATCH', `/access-profiles/${profileId}`, {
      name: updatedName,
      description: 'Updated description',
    });
    expect(r26.status).toBe(403);
    expect(r26.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R26',
      file: {
        targetType: 'profile.definition',
        targetId: profileId,
      },
    });
    const f26 = await fileBearer(ADMIN_BEARER, r26.json.file);
    expect(f26.status).toBe(202);
    expect((await decide(OPERATOR, f26.json.approval.id)).status).toBe(403);
    expect((await decide(ADMIN2, f26.json.approval.id)).status).toBe(200);

    // R28: POST /access-profiles/:id/versions
    const rules = [
      {
        resourceType: 'project',
        selectorForm: 'all-of-type',
        selectorIds: [],
        verbs: ['read'],
      },
    ];
    const r28 = await call(ADMIN_BEARER, 'POST', `/access-profiles/${profileId}/versions`, { rules });
    expect(r28.status).toBe(403);
    expect(r28.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R28',
      file: {
        targetType: 'profile.definition',
        targetId: profileId,
      },
    });
    const f28 = await fileBearer(ADMIN_BEARER, r28.json.file);
    expect(f28.status).toBe(202);
    const id28 = String(f28.json.approval.id);
    expect((await decide(ROOT, id28)).status).toBe(200);
    const row28 = await approvalRow(id28);
    const versionId = String(parseJson(row28.applied_effect)?.version?.id);
    expect(versionId).toMatch(/^[0-9a-f-]{36}$/i);

    // R29: POST /access-profiles/:id/publish
    const r29 = await call(ADMIN_BEARER, 'POST', `/access-profiles/${profileId}/publish`, { versionId });
    expect(r29.status).toBe(403);
    expect(r29.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R29',
      file: {
        targetType: 'profile.definition',
        targetId: profileId,
      },
    });
    const f29 = await fileBearer(ADMIN_BEARER, r29.json.file);
    expect(f29.status).toBe(202);
    const id29 = String(f29.json.approval.id);
    expect((await decide(OPERATOR, id29)).status).toBe(403);
    expect((await decide(ADMIN2, id29)).status).toBe(200);

    const profDb = (await pool.query('SELECT published_version_id FROM access_profiles WHERE id = $1', [profileId])).rows[0];
    expect(String(profDb.published_version_id)).toBe(versionId);

    const publishAudit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'profile.publish' AND resource_id = $1`,
      [profileId],
    );
    expect(publishAudit.rows.length).toBe(1);
    expect(parseJson(publishAudit.rows[0].metadata).decisionLedger).toMatchObject({
      approvalId: id29,
      targetType: 'profile.definition',
    });

    // R27: DELETE /access-profiles/:id on a fresh draft profile
    const draftName = `t3b-draft-${tag()}`;
    const fDraft = await fileSession(ROOT, {
      targetType: 'profile.definition',
      targetId: draftName,
      change: { operation: 'create', name: draftName },
    });
    expect((await decide(ADMIN2, fDraft.json.approval.id)).status).toBe(200);
    const draftId = String(parseJson((await approvalRow(fDraft.json.approval.id)).applied_effect)?.profile?.id);

    const r27 = await call(ADMIN_BEARER, 'DELETE', `/access-profiles/${draftId}`);
    expect(r27.status).toBe(403);
    expect(r27.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'R27',
      file: {
        targetType: 'profile.definition',
        targetId: draftId,
      },
    });
    const f27 = await fileBearer(ADMIN_BEARER, r27.json.file);
    expect(f27.status).toBe(202);
    expect((await decide(ROOT, f27.json.approval.id)).status).toBe(200);
    const afterDraftDel = await pool.query('SELECT id FROM access_profiles WHERE id = $1', [draftId]);
    expect(afterDraftDel.rows).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// (d22-7) plugin.capability (PL1–PL3) + S8 coexistence
// ═══════════════════════════════════════════════════════════════════════════

describe('(d22-7) plugin.capability (PL1–PL3) and S8 coexistence', () => {
  it('d22-7a: bearer calls to PL1..PL3 return 403 with top-level file hint and file cleanly; policy, settings, and cleanup apply in transaction while S8 capability grants continue to work', async () => {
    // PL1: PUT /plugin-admin/:name/policy
    const pl1 = await call(ADMIN_BEARER, 'PUT', `/plugin-admin/${PLUGIN_NAME}/policy`, {
      availability: 'available',
      clearChoices: true,
    });
    expect(pl1.status).toBe(403);
    expect(pl1.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'PL1',
      file: {
        targetType: 'plugin.capability',
        targetId: PLUGIN_NAME,
        change: {
          operation: 'policy',
          availability: 'available',
          clearChoices: true,
        },
      },
    });

    // Ordinary user refused for PL1
    const userPl1 = await fileSession(USER, pl1.json.file);
    expect([userPl1.status, userPl1.json.code]).toEqual([403, 'REQUEST_STANDING_NONE']);

    // Grantee refused on PL1
    const granteePl1 = await fileSession(OPERATOR, {
      ...pl1.json.file,
      granteePrincipalId: USER.principalId,
    });
    expect([granteePl1.status, granteePl1.json.code]).toEqual([422, 'GRANTEE_NOT_ADMISSIBLE']);

    // File PL1 via pl1.json.file
    const fPl1 = await fileBearer(ADMIN_BEARER, pl1.json.file);
    expect([fPl1.status, fPl1.json?.code, fPl1.json?.message]).toEqual([202, undefined, undefined]);
    const idPl1 = String(fPl1.json.approval.id);
    const rowPl1 = await approvalRow(idPl1);
    expect([rowPl1.grantee_type, rowPl1.grantee_principal_id]).toEqual([null, null]);

    expect((await decide(ROOT, idPl1)).status).toBe(200);
    const polDb = (await pool.query('SELECT availability FROM plugin_policies WHERE plugin_name = $1', [PLUGIN_NAME])).rows[0];
    expect(polDb.availability).toBe('available');

    const auditPl1 = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'plugin.policy.set' AND resource_id = $1 AND metadata->'decisionLedger'->>'approvalId' = $2`,
      [PLUGIN_NAME, idPl1],
    );
    expect(auditPl1.rows.length).toBe(1);

    // PL2: PUT /plugin-admin/:name/settings
    const pl2 = await call(ADMIN_BEARER, 'PUT', `/plugin-admin/${PLUGIN_NAME}/settings`, {
      values: { 'max-retries': 5, 'endpoint-label': 'prod-ep' },
      lockedKeys: ['endpoint-label'],
    });
    expect(pl2.status).toBe(403);
    expect(pl2.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'PL2',
      file: {
        targetType: 'plugin.capability',
        targetId: PLUGIN_NAME,
        change: {
          operation: 'settings',
          values: { 'max-retries': 5, 'endpoint-label': 'prod-ep' },
          lockedKeys: ['endpoint-label'],
        },
      },
    });

    // Secret key in PL2 values refused
    const secretPl2 = await fileBearer(ADMIN_BEARER, {
      targetType: 'plugin.capability',
      targetId: PLUGIN_NAME,
      change: {
        operation: 'settings',
        values: { apiKey: 'sk-secret' },
      },
    });
    expect([secretPl2.status, secretPl2.json.code]).toEqual([422, 'SECRET_VALUE_REFUSED']);

    const fPl2 = await fileBearer(ADMIN_BEARER, pl2.json.file);
    expect(fPl2.status).toBe(202);
    const idPl2 = String(fPl2.json.approval.id);
    expect((await decide(OPERATOR, idPl2)).status).toBe(200);

    const setDb = (
      await pool.query('SELECT settings_values, locked_keys FROM plugin_settings WHERE plugin_name = $1 AND layer = $2', [
        PLUGIN_NAME,
        'deployment',
      ])
    ).rows[0];
    expect(parseJson(setDb.settings_values)).toEqual({ 'max-retries': 5, 'endpoint-label': 'prod-ep' });
    expect(setDb.locked_keys).toEqual(['endpoint-label']);

    // PL3: POST /plugin-admin/:name/settings/cleanup
    const pl3 = await call(ADMIN_BEARER, 'POST', `/plugin-admin/${PLUGIN_NAME}/settings/cleanup`, {});
    expect(pl3.status).toBe(403);
    expect(pl3.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'PL3',
      file: {
        targetType: 'plugin.capability',
        targetId: PLUGIN_NAME,
        change: { operation: 'cleanup' },
      },
    });
    const fPl3 = await fileBearer(ADMIN_BEARER, pl3.json.file);
    expect(fPl3.status).toBe(202);
    const idPl3 = String(fPl3.json.approval.id);
    expect((await decide(ROOT, idPl3)).status).toBe(200);

    const auditPl3 = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'plugin.settings.cleanup' AND resource_id = $1 AND metadata->'decisionLedger'->>'approvalId' = $2`,
      [PLUGIN_NAME, idPl3],
    );
    expect(auditPl3.rows.length).toBe(1);

    // S8 coexistence: restore availability to 'required' and verify ordinary user can still file S8 capability grant
    const restorePol = await fileSession(ROOT, {
      targetType: 'plugin.capability',
      targetId: PLUGIN_NAME,
      change: { operation: 'policy', availability: 'required' },
    });
    expect((await decide(ADMIN2, restorePol.json.approval.id)).status).toBe(200);

    const s8File = await fileSession(USER, {
      targetType: 'plugin.capability',
      targetId: PLUGIN_NAME,
      change: { capability: 'generate' },
    });
    expect(s8File.status).toBe(202);
    expect((await decide(ROOT, s8File.json.approval.id)).status).toBe(200);
  });
});

});
