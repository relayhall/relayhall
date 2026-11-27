/**
 * F2-MAIN T3c Remaining Targets Live Suite (owner ruling E721, ratified
 * design MAIN-DERIVES-REFOLD-DRAFT-2026-11-04-v5.md sha 598c4e75, sections 3.1,
 * 4.4, 6, 7 row T3c, 8.2 and 8.4):
 *
 *   - (M-static) & (M): Migration 186 (`186_main_t3c_rest_targets.sql`),
 *     restating all 62 target types from 185 + the 4 new T3c target types
 *     (`task.stream_redact`, `task.native_quarantine`,
 *     `project.create_group_owned`, `group.home_pointer`)
 *     = 66 target types in full by name in `approvals_target_type_check`.
 *   - (d22-1) `task.stream_redact` (`T7`: `POST /tasks/:id/stream/:entryId/redact`)
 *   - (d22-2) `task.native_quarantine` (`T8`, `T9`: `POST /tasks/:id/native-executions/quarantine` and `/dry-run`)
 *   - (d22-3) `project.create_group_owned` (`PJ6`: `POST /projects` with Group owner)
 *   - (d22-4) `group.home_pointer` (`R17`: `DELETE /groups/:id/home-pointers`)
 *
 * DESTRUCTIVE: runs against a disposable local PostgreSQL database (`RELAYHALL_TEST_DB_URL`).
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');
const FILE_185 = '185_main_t3b_config_targets.sql';
const FILE_186 = '186_main_t3c_rest_targets.sql';

const EXPECTED_66_TARGET_TYPES = [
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
  // 4 from migration 186 (T3c):
  'task.stream_redact', 'task.native_quarantine',
  'project.create_group_owned', 'group.home_pointer',
] as const;

const T3C_NEW_TARGETS = [
  'task.stream_redact',
  'task.native_quarantine',
  'project.create_group_owned',
  'group.home_pointer',
] as const;

function vocabularyOf(filePath: string): string[] {
  const sql = fs.readFileSync(filePath, 'utf8');
  const blockMatch = sql.match(/target_type\s+IN\s*\(([\s\S]*?)\)\s*\)/i);
  if (!blockMatch) return [];
  return Array.from(blockMatch[1].matchAll(/'([^']+)'/g), (m) => m[1]);
}

// ═══════════════════════════════════════════════════════════════════════════
// (M-static) Static migration 186 & vocabulary verification
// ═══════════════════════════════════════════════════════════════════════════

describe('(M-static) Migration 186 static file and target vocabulary', () => {
  it('M-static: 186_main_t3c_rest_targets.sql is registered in RESERVED and restates all 66 target types in full by name', () => {
    const sql185Path = path.join(MIGRATIONS_DIR, FILE_185);
    const sql186Path = path.join(MIGRATIONS_DIR, FILE_186);
    expect(fs.existsSync(sql186Path)).toBe(true);
    const sql = fs.readFileSync(sql186Path, 'utf8');
    expect(sql).toContain('DROP CONSTRAINT IF EXISTS approvals_target_type_check');
    expect(sql).toContain('ADD CONSTRAINT approvals_target_type_check');

    const quoted185 = vocabularyOf(sql185Path);
    const quoted186 = vocabularyOf(sql186Path);
    expect(quoted185.length).toBe(62);
    expect(quoted186.length).toBe(66);
    expect(quoted186).toEqual([...quoted185, ...T3C_NEW_TARGETS]);
    expect(quoted186).toEqual([...EXPECTED_66_TARGET_TYPES]);

    const reserved = fs.readFileSync(path.join(MIGRATIONS_DIR, 'RESERVED'), 'utf8');
    expect(reserved).toMatch(/^186\s+/m);

    const { CHANGE_TARGET_TYPES, T3C_REST_TARGET_TYPES, BUILT_TARGET_TYPES } = require('../utils/changeTargets');
    expect([...T3C_REST_TARGET_TYPES]).toEqual([...T3C_NEW_TARGETS]);
    expect(CHANGE_TARGET_TYPES.slice(0, 66)).toEqual([...EXPECTED_66_TARGET_TYPES]);
    for (const target of T3C_NEW_TARGETS) {
      expect(BUILT_TARGET_TYPES).toContain(target);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Live DB harness setup
// ═══════════════════════════════════════════════════════════════════════════

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
const HAS_LIVE_DB = Boolean(TEST_DB_URL) || requireLiveDatabase('t3cRestTargetsLive', TEST_DB_URL);
const describeLive = HAS_LIVE_DB ? describe : describe.skip;

describeLive('F2-MAIN T3c live PostgreSQL suite (migration 186, d22-1..4)', () => {
  const DEPLOYMENT_ID = '99999999-9999-4999-8999-999999999999';

  if (TEST_DB_URL) {
    const parsed = new URL(TEST_DB_URL);
    const TEST_DB_NAME = parsed.pathname.replace(/^\/+/, '');
    const localDisposable =
      ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname) &&
      (TEST_DB_NAME.endsWith('_test') || TEST_DB_NAME === 'relayhall_test');
    const ciService =
      process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
    if (
      !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
      ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME) ||
      (!localDisposable && !ciService)
    ) {
      throw new Error(`t3cRestTargetsLive refuses the non-disposable database target named "${TEST_DB_NAME}"`);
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
      TASK_STREAM_REDACTION_HMAC_KEY: 't3c-stream-redaction-hmac-test-key-0123456789abcdef',
      RELAYHALL_DEPLOYMENT_ID: DEPLOYMENT_ID,
    });
  }

  const express = require('express');
  const { pool } = require('../db/connection');
  const { registerProtectedRoutes } = require('../routeRegistry');
  const { authMiddleware } = require('../middleware/auth');
  const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
  const { apiErrorHandler } = require('../utils/apiErrors');
  const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
  const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
  const { stepUpService } = require('../services/StepUpService');
  const { principalService } = require('../services/PrincipalService');

  jest.setTimeout(240_000);

  const REASON = 'T3c remaining target drill: governance change requested for review and decision.';
  const tag = (): string => crypto.randomBytes(4).toString('hex');
  const parseJson = (v: unknown): any => (typeof v === 'string' ? JSON.parse(v) : v);
  const sha256Hex = (v: string): string => crypto.createHash('sha256').update(v, 'utf8').digest('hex');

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

  let ROOT: Caller;
  let OPERATOR: Caller;
  let USER: Caller;
  let GROUP_OWNER: Caller;
  let ADMIN_BEARER: Bearer;
  let USER_BEARER: Bearer;

  let testProjectId: string;
  let testTaskId: string;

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
    const handle = `t3c-${label}-${tag()}`;
    const res = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role)
       VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
      [handle, `T3c ${label}`, role],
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
    const handle = `t3c-${label}-${tag()}`;
    const created = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', $2, 'T3c test connector', $3::jsonb) RETURNING id`,
      [handle, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    );
    const id = String(created.rows[0].id);
    await pool.query(
      `INSERT INTO services (slug, name, description, kind, runtime_mode, status, principal_id)
       VALUES ($1, $1, 'T3c test connector service', 'connector', 'direct', 'published', $2)`,
      [handle, id],
    );
    const issued = await principalService.issueCredential(
      {
        principalId: id,
        scopes,
        label: `t3c-cred-${tag()}`,
        transport: 'any',
      },
      { handle: 't3c-suite', authMethod: 'system' as const },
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

  async function createGroupFixture(label: string, featured = true): Promise<string> {
    const groupId = crypto.randomUUID();
    const handle = `group:${groupId}`;
    const name = `T3c Group ${label} ${tag()}`;
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status)
       VALUES ($1, 'group', $2, $3, 'active')`,
      [groupId, handle, name],
    );
    await pool.query(
      `INSERT INTO groups (id, name, description, featured)
       VALUES ($1, $2, 'T3c test group', $3)`,
      [groupId, name, featured],
    );
    return groupId;
  }

  beforeAll(async () => {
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
    OPERATOR = await person('operator', 'operator');
    USER = await person('user', 'editor');
    GROUP_OWNER = await person('group-owner', 'editor');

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
      [
        'principals:read',
        'principals:write',
        'tasks:read',
        'tasks:write',
        'projects:read',
        'projects:write',
      ],
      'user-bearer',
    );

    const projAns = await call(ROOT, 'POST', '/projects', {
      name: `T3c Project ${tag()}`,
      description: 'Project for T3c task stream and quarantine drills',
    });
    expect(projAns.status).toBe(201);
    testProjectId = String(projAns.json.project.id);

    // Grant read on testProjectId to USER so USER_BEARER can see the Task and hit the standing check
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, 'project', $2, 'read', $3)
       ON CONFLICT DO NOTHING`,
      [USER.principalId, testProjectId, ROOT.principalId],
    );

    const taskAns = await call(ROOT, 'POST', '/tasks', {
      title: `T3c Task ${tag()}`,
      description: 'Task for T3c stream redaction and quarantine import drills',
      projectId: testProjectId,
      status: 'todo',
    });
    expect(taskAns.status).toBe(201);
    testTaskId = String(taskAns.json.task.id);
    await pool.query("UPDATE tasks SET visibility = 'public' WHERE id = $1", [testTaskId]);
  });

  afterAll(async () => {
    if (server) {
      (server as any).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await pool.end();
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // (M) Live PostgreSQL constraint checks for migration 186
  // ═══════════════════════════════════════════════════════════════════════════

  describe('(M) Live PostgreSQL constraint checks for migration 186', () => {
    it('M186-1: pg_get_constraintdef on approvals_target_type_check contains all 66 target types in exact order', async () => {
      const res = await pool.query(
        `SELECT pg_get_constraintdef(oid) AS def
           FROM pg_constraint
          WHERE conrelid = 'approvals'::regclass
            AND conname = 'approvals_target_type_check'`,
      );
      expect(res.rows.length).toBe(1);
      const def = String(res.rows[0].def);
      const live = [...def.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1]);
      expect(live.slice(0, 66)).toEqual([...EXPECTED_66_TARGET_TYPES]);
    });

    it('M186-2: direct SQL INSERT into approvals succeeds inside a rolled-back transaction for all 4 new T3c target types', async () => {
      const client = await pool.connect();
      try {
        for (const targetType of T3C_NEW_TARGETS) {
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

    it('M186-3: direct SQL INSERT with unknown target_type is rejected (23514), and 185 -> 186 upgrade refuses the 4 new types before 186 and admits them after', async () => {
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
               'unknown.t3c_target', 'test-target-id', '{"type":"unknown.t3c_target","before":{},"requested":{}}'::jsonb
             )`,
            [ROOT.principalId, REASON],
          ),
        ).rejects.toMatchObject({ code: '23514' });
        await client.query('ROLLBACK');

        // Verify upgrade from 185 -> 186 inside a rolled-back transaction
        await client.query('BEGIN');
        await setAsideRowsOnlyLaterMigrationsAdmit(client, FILE_185);
        await client.query(fs.readFileSync(path.join(MIGRATIONS_DIR, FILE_185), 'utf8'));
        for (const targetType of T3C_NEW_TARGETS) {
          await client.query('SAVEPOINT sp_before_186');
          await expect(
            client.query(
              `INSERT INTO approvals (
                 kind, status, requester_principal_id, session_evidence,
                 requested_scopes, requested_rules, reason, pending_expires_at,
                 target_type, target_id, change_spec
               ) VALUES (
                 'change', 'pending', $1, '{"door":"request","authMethod":"session","standing":"root"}'::jsonb,
                 '[]'::jsonb, '[]'::jsonb, $2, NOW() + INTERVAL '7 days',
                 $3, 'test-target-id', '{}'::jsonb
               )`,
              [ROOT.principalId, REASON, targetType],
            ),
          ).rejects.toMatchObject({ code: '23514' });
          await client.query('ROLLBACK TO SAVEPOINT sp_before_186');
        }
        await client.query(fs.readFileSync(path.join(MIGRATIONS_DIR, FILE_186), 'utf8'));
        for (const targetType of T3C_NEW_TARGETS) {
          const ins = await client.query(
            `INSERT INTO approvals (
               kind, status, requester_principal_id, session_evidence,
               requested_scopes, requested_rules, reason, pending_expires_at,
               target_type, target_id, change_spec
             ) VALUES (
               'change', 'pending', $1, '{"door":"request","authMethod":"session","standing":"root"}'::jsonb,
               '[]'::jsonb, '[]'::jsonb, $2, NOW() + INTERVAL '7 days',
               $3, 'test-target-id', '{}'::jsonb
             ) RETURNING target_type`,
            [ROOT.principalId, REASON, targetType],
          );
          expect(ins.rows[0].target_type).toBe(targetType);
        }
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // (d22-1) task.stream_redact (T7: POST /tasks/:id/stream/:entryId/redact)
  // ═══════════════════════════════════════════════════════════════════════════

  describe('(d22-1) task.stream_redact (T7)', () => {
    async function insertStreamEntry(content: string): Promise<string> {
      const entryId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO task_stream_entries (id, task_id, provenance, event_type, content, author_principal_id, author_handle)
         VALUES ($1, $2, 'authored', 'note', $3, $4, $5)`,
        [entryId, testTaskId, content, USER.principalId, USER.handle],
      );
      return entryId;
    }

    it('d22-1a: bearer call to POST /tasks/:id/stream/:entryId/redact returns 403 with top-level T7 file hint that files directly on POST /delegation/access-requests', async () => {
      const entryId = await insertStreamEntry('Contains secret token sk-live-9876543210 inside note');
      const refused = await call(ADMIN_BEARER, 'POST', `/tasks/${testTaskId}/stream/${entryId}/redact`, {
        mode: 'span',
        reason: 'secret-hygiene',
        target: 'sk-live-9876543210',
      });
      expect(refused.status).toBe(403);
      expect(refused.json).toMatchObject({
        code: 'ROOT_REQUIRED',
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'T7',
        file: {
          targetType: 'task.stream_redact',
          targetId: testTaskId,
          change: {
            entryId,
            mode: 'span',
            reason: 'secret-hygiene',
            target: 'sk-live-9876543210',
          },
        },
      });

      const filed = await fileBearer(ADMIN_BEARER, refused.json.file);
      expect(filed.status).toBe(202);
      const approvalId = String(filed.json.approval.id);
      const row = await approvalRow(approvalId);
      expect(row.target_type).toBe('task.stream_redact');
      expect(row.target_id).toBe(testTaskId);
      expect(row.grantee_type).toBeNull();
      expect(row.grantee_principal_id).toBeNull();

      // Non-root administrator (OPERATOR) cannot decide task.stream_redact because direct act is ROOT_REQUIRED
      const opDecide = await decide(OPERATOR, approvalId, 'approve');
      expect(opDecide.status).toBe(403);
      expect(opDecide.json?.code).toBe('APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR');

      // ROOT decides and applies the redaction inside the decision transaction
      const rootDecide = await decide(ROOT, approvalId, 'approve');
      expect(rootDecide.status).toBe(200);

      const entryAfter = (
        await pool.query('SELECT content, redacted_at, redaction_mode FROM task_stream_entries WHERE id = $1', [entryId])
      ).rows[0];
      expect(entryAfter.content).toBe('Contains secret token [REDACTED] inside note');
      expect(entryAfter.redacted_at).not.toBeNull();
      expect(entryAfter.redaction_mode).toBe('span');

      const redactionLog = (
        await pool.query('SELECT * FROM task_stream_redactions WHERE stream_entry_id = $1', [entryId])
      ).rows;
      expect(redactionLog.length).toBe(1);
      expect(redactionLog[0].reason_category).toBe('secret-hygiene');

      const audits = (
        await pool.query(
          `SELECT metadata FROM audit_events WHERE action = 'task.stream_redact' AND resource_id = $1 ORDER BY occurred_at DESC`,
          [testTaskId],
        )
      ).rows;
      const matchingAudit = audits.find((r: any) => parseJson(r.metadata)?.decisionLedger?.approvalId === approvalId);
      expect(matchingAudit).toBeDefined();
      expect(parseJson(matchingAudit.metadata).decisionLedger).toMatchObject({
        approvalId,
        kind: 'change',
        targetType: 'task.stream_redact',
        deciderStanding: 'root',
      });
    });

    it('d22-1b: enforces objectOnly grantee rejection, ordinary user standing rejection, and staleness when entry is already redacted before decision', async () => {
      const entryId = await insertStreamEntry('Tombstone target entry');

      // granteePrincipalId is rejected with 422 GRANTEE_NOT_ADMISSIBLE
      const withGrantee = await fileBearer(ADMIN_BEARER, {
        targetType: 'task.stream_redact',
        targetId: testTaskId,
        granteePrincipalId: USER.principalId,
        change: { entryId, mode: 'tombstone', reason: 'owner-order' },
      });
      expect(withGrantee.status).toBe(422);
      expect(withGrantee.json?.code).toBe('GRANTEE_NOT_ADMISSIBLE');

      // Ordinary user bearer is rejected with 403 REQUEST_STANDING_NONE
      const userAttempt = await fileBearer(USER_BEARER, {
        targetType: 'task.stream_redact',
        targetId: testTaskId,
        change: { entryId, mode: 'tombstone', reason: 'owner-order' },
      });
      expect(userAttempt.status).toBe(403);
      expect(userAttempt.json?.code).toBe('REQUEST_STANDING_NONE');

      // File valid request, then redact the entry directly as ROOT before deciding -> 409 EDIT_STALE
      const filed = await fileSession(OPERATOR, {
        targetType: 'task.stream_redact',
        targetId: testTaskId,
        change: { entryId, mode: 'tombstone', reason: 'owner-order' },
      });
      expect(filed.status).toBe(202);
      const approvalId = String(filed.json.approval.id);

      const directRedact = await call(ROOT, 'POST', `/tasks/${testTaskId}/stream/${entryId}/redact`, {
        mode: 'tombstone',
        reason: 'owner-order',
      });
      expect(directRedact.status).toBe(200);

      const staleDecide = await decide(ROOT, approvalId, 'approve');
      expect(staleDecide.status).toBe(409);
      expect(staleDecide.json?.code).toBe('EDIT_STALE');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // (d22-2) task.native_quarantine (T8, T9: POST /tasks/:id/native-executions/quarantine[/dry-run])
  // ═══════════════════════════════════════════════════════════════════════════

  describe('(d22-2) task.native_quarantine (T8, T9)', () => {
    function buildValidQuarantineManifest(storeId: string): Record<string, unknown> {
      const reservationId = crypto.randomUUID();
      return {
        schemaVersion: 1,
        deploymentId: DEPLOYMENT_ID,
        storeId,
        snapshotSha256: sha256Hex(`snapshot-${storeId}`),
        taskId: testTaskId,
        legacyReservation: {
          taskId: testTaskId,
          reservationId,
          cursor: '1',
          descriptionSha256: sha256Hex('legacy-task-description'),
          reservedAt: '2026-11-01T10:00:00Z',
          expiresAt: '2026-11-01T11:00:00Z',
        },
        bindRows: [],
        consumeRows: [],
        jobs: [],
        outbox: [],
        artifacts: [],
      };
    }

    it('d22-2a: bearer calls to T9 (dry-run) and T8 (import) return 403 with top-level file hints that file (202) and decide (200) with decisionLedger', async () => {
      const storeId = crypto.randomUUID();
      const manifest = buildValidQuarantineManifest(storeId);

      // 1. T9 (dry-run) bearer refusal -> file -> decide
      const r9 = await call(
        ADMIN_BEARER,
        'POST',
        `/tasks/${testTaskId}/native-executions/quarantine/dry-run`,
        manifest,
      );
      expect(r9.status).toBe(403);
      expect(r9.json).toMatchObject({
        code: 'FORBIDDEN',
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'T9',
        file: {
          targetType: 'task.native_quarantine',
          targetId: testTaskId,
          change: {
            ...manifest,
            dryRun: true,
          },
        },
      });

      const f9 = await fileBearer(ADMIN_BEARER, r9.json.file);
      expect(f9.status).toBe(202);
      const dryApprovalId = String(f9.json.approval.id);
      // RF-1 (section 8.3): the direct quarantine import needs a root session on every actor, so an
      // administrator who is not root is refused the approval too; a root session decides.
      const opD9 = await decide(OPERATOR, dryApprovalId, 'approve');
      expect([opD9.status, opD9.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
      const d9 = await decide(ROOT, dryApprovalId, 'approve');
      expect(d9.status).toBe(200);

      // Dry-run does not insert a row into task_native_import_quarantine
      const afterDry = await pool.query(
        'SELECT * FROM task_native_import_quarantine WHERE deployment_id = $1 AND store_id = $2 AND task_id = $3',
        [DEPLOYMENT_ID, storeId, testTaskId],
      );
      expect(afterDry.rows.length).toBe(0);

      const dryAudits = (
        await pool.query(
          `SELECT metadata FROM audit_events WHERE action = 'task.native_quarantine.dry_run' AND resource_id = $1 ORDER BY occurred_at DESC`,
          [testTaskId],
        )
      ).rows;
      expect(
        dryAudits.some((r: any) => parseJson(r.metadata)?.decisionLedger?.approvalId === dryApprovalId),
      ).toBe(true);

      // 2. T8 (import) bearer refusal -> file -> decide
      const r8 = await call(
        ADMIN_BEARER,
        'POST',
        `/tasks/${testTaskId}/native-executions/quarantine`,
        manifest,
      );
      expect(r8.status).toBe(403);
      expect(r8.json).toMatchObject({
        code: 'FORBIDDEN',
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'T8',
        file: {
          targetType: 'task.native_quarantine',
          targetId: testTaskId,
          change: {
            ...manifest,
            dryRun: false,
          },
        },
      });

      const f8 = await fileBearer(ADMIN_BEARER, r8.json.file);
      expect(f8.status).toBe(202);
      const importApprovalId = String(f8.json.approval.id);
      const row8 = await approvalRow(importApprovalId);
      expect(row8.grantee_type).toBeNull();
      expect(row8.grantee_principal_id).toBeNull();

      const d8 = await decide(ROOT, importApprovalId, 'approve');
      expect(d8.status).toBe(200);

      const afterImport = await pool.query(
        'SELECT * FROM task_native_import_quarantine WHERE deployment_id = $1 AND store_id = $2 AND task_id = $3',
        [DEPLOYMENT_ID, storeId, testTaskId],
      );
      expect(afterImport.rows.length).toBe(1);
      expect(afterImport.rows[0].snapshot_digest).toBe(manifest.snapshotSha256);

      const importAudits = (
        await pool.query(
          `SELECT metadata FROM audit_events WHERE action = 'task.native_quarantine' AND resource_id = $1 ORDER BY occurred_at DESC`,
          [testTaskId],
        )
      ).rows;
      expect(
        importAudits.some((r: any) => parseJson(r.metadata)?.decisionLedger?.approvalId === importApprovalId),
      ).toBe(true);
    });

    it('d22-2b: enforces objectOnly grantee rejection, ordinary user standing rejection, and staleness when quarantine state changes before decision', async () => {
      const storeId = crypto.randomUUID();
      const manifest = buildValidQuarantineManifest(storeId);

      const withGrantee = await fileBearer(ADMIN_BEARER, {
        targetType: 'task.native_quarantine',
        targetId: testTaskId,
        granteePrincipalId: USER.principalId,
        change: { ...manifest, dryRun: false },
      });
      expect(withGrantee.status).toBe(422);
      expect(withGrantee.json?.code).toBe('GRANTEE_NOT_ADMISSIBLE');

      const userAttempt = await fileBearer(USER_BEARER, {
        targetType: 'task.native_quarantine',
        targetId: testTaskId,
        change: { ...manifest, dryRun: false },
      });
      expect(userAttempt.status).toBe(403);
      expect(userAttempt.json?.code).toBe('REQUEST_STANDING_NONE');

      // File valid request, then import directly as ROOT before deciding -> 409 EDIT_STALE
      const filed = await fileBearer(ADMIN_BEARER, {
        targetType: 'task.native_quarantine',
        targetId: testTaskId,
        change: { ...manifest, dryRun: false },
      });
      expect(filed.status).toBe(202);
      const approvalId = String(filed.json.approval.id);

      const directImport = await call(
        ROOT,
        'POST',
        `/tasks/${testTaskId}/native-executions/quarantine`,
        manifest,
      );
      expect(directImport.status).toBe(200);

      const staleDecide = await decide(ROOT, approvalId, 'approve');
      expect(staleDecide.status).toBe(409);
      expect(staleDecide.json?.code).toBe('EDIT_STALE');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // (d22-3) project.create_group_owned (PJ6: POST /projects with Group owner)
  // ═══════════════════════════════════════════════════════════════════════════

  describe('(d22-3) project.create_group_owned (PJ6)', () => {
    it('d22-3a: bearer call to POST /projects with Group owner returns 403 GROUP_OWNER_SESSION_ONLY with top-level PJ6 file hint that files (202) and decides (200) creating the Group-owned Project with decisionLedger', async () => {
      const groupId = await createGroupFixture('pj6-main', true);
      const allocatedProjectId = crypto.randomUUID();
      const projectName = `T3c Group Owned Project ${tag()}`;

      const refused = await call(ADMIN_BEARER, 'POST', '/projects', {
        name: projectName,
        description: 'Created via PJ6 change request',
        goal: 'Verify T3c PJ6 end-to-end',
        ownerPrincipalId: groupId,
        projectId: allocatedProjectId,
        stepUpToken: 'bearer-unused-token',
      });
      expect(refused.status).toBe(403);
      expect(refused.json).toMatchObject({
        code: 'GROUP_OWNER_SESSION_ONLY',
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'PJ6',
        file: {
          targetType: 'project.create_group_owned',
          targetId: allocatedProjectId,
          change: {
            name: projectName,
            description: 'Created via PJ6 change request',
            goal: 'Verify T3c PJ6 end-to-end',
            ownerPrincipalId: groupId,
            projectId: allocatedProjectId,
          },
        },
      });

      const filed = await fileBearer(ADMIN_BEARER, refused.json.file);
      expect(filed.status).toBe(202);
      const approvalId = String(filed.json.approval.id);
      const row = await approvalRow(approvalId);
      expect(row.target_type).toBe('project.create_group_owned');
      expect(row.target_id).toBe(allocatedProjectId);
      expect(row.grantee_type).toBeNull();
      expect(row.grantee_principal_id).toBeNull();

      const decided = await decide(OPERATOR, approvalId, 'approve');
      expect(decided.status).toBe(200);

      const projRow = (
        await pool.query('SELECT id, name, owner_principal_id, status FROM projects WHERE id = $1', [allocatedProjectId])
      ).rows[0];
      expect(projRow).toBeDefined();
      expect(projRow.name).toBe(projectName);
      expect(String(projRow.owner_principal_id)).toBe(groupId);
      expect(projRow.status).toBe('active');

      const audits = (
        await pool.query(
          `SELECT metadata FROM audit_events WHERE action = 'project.owner.change' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC`,
          [allocatedProjectId],
        )
      ).rows;
      expect(audits.length).toBeGreaterThanOrEqual(1);
      const meta = parseJson(audits[0].metadata);
      expect(meta).toMatchObject({
        approvalId,
        kind: 'change',
        targetType: 'project.create_group_owned',
        newOwnerPrincipalId: groupId,
        newOwnerKind: 'group',
        atCreation: true,
        decisionLedger: {
          approvalId,
          kind: 'change',
          targetType: 'project.create_group_owned',
        },
      });
    });

    it('d22-3b: enforces objectOnly grantee rejection, non-steward standing rejection, live Group owner standing admission, and staleness on project name collision', async () => {
      const groupId = await createGroupFixture('pj6-steward', true);
      await pool.query(
        `INSERT INTO group_members (group_id, account_principal_id, source, added_by_principal_id)
         VALUES ($1, $2, 'local', $3)`,
        [groupId, GROUP_OWNER.principalId, ROOT.principalId],
      );
      await pool.query(
        `INSERT INTO group_stewards (group_id, account_principal_id, role, appointed_by_principal_id)
         VALUES ($1, $2, 'owner', $3)`,
        [groupId, GROUP_OWNER.principalId, ROOT.principalId],
      );

      const allocatedProjectId = crypto.randomUUID();
      const projectName = `T3c Steward Group Project ${tag()}`;

      // granteePrincipalId rejected
      const withGrantee = await fileBearer(ADMIN_BEARER, {
        targetType: 'project.create_group_owned',
        targetId: allocatedProjectId,
        granteePrincipalId: USER.principalId,
        change: {
          name: projectName,
          ownerPrincipalId: groupId,
          projectId: allocatedProjectId,
        },
      });
      expect(withGrantee.status).toBe(422);
      expect(withGrantee.json?.code).toBe('GRANTEE_NOT_ADMISSIBLE');

      // Unrelated ordinary user rejected
      const userAttempt = await fileBearer(USER_BEARER, {
        targetType: 'project.create_group_owned',
        targetId: allocatedProjectId,
        change: {
          name: projectName,
          ownerPrincipalId: groupId,
          projectId: allocatedProjectId,
        },
      });
      expect(userAttempt.status).toBe(403);
      expect(userAttempt.json?.code).toBe('REQUEST_STANDING_NONE');

      // Live Group owner can file via session
      const stewardFiled = await fileSession(GROUP_OWNER, {
        targetType: 'project.create_group_owned',
        targetId: allocatedProjectId,
        change: {
          name: projectName,
          ownerPrincipalId: groupId,
          projectId: allocatedProjectId,
        },
      });
      expect(stewardFiled.status).toBe(202);
      const approvalId = String(stewardFiled.json.approval.id);

      // Create another active project with the same name before decision -> 409 EDIT_STALE
      const collideAns = await call(ROOT, 'POST', '/projects', {
        name: projectName,
      });
      expect(collideAns.status).toBe(201);

      const staleDecide = await decide(ROOT, approvalId, 'approve');
      expect(staleDecide.status).toBe(409);
      expect(staleDecide.json?.code).toBe('EDIT_STALE');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // (d22-4) group.home_pointer (R17: DELETE /groups/:id/home-pointers)
  // ═══════════════════════════════════════════════════════════════════════════

  describe('(d22-4) group.home_pointer (R17)', () => {
    it('d22-4a: bearer call to DELETE /groups/:id/home-pointers returns 403 with top-level R17 file hint that files (202) and decides (200) clearing all home pointers with decisionLedger', async () => {
      const groupId = await createGroupFixture('r17-home', true);
      // Add USER and GROUP_OWNER to the group and set their home pointers to groupId
      for (const who of [USER, GROUP_OWNER]) {
        await pool.query(
          `INSERT INTO group_members (group_id, account_principal_id, source, added_by_principal_id)
           VALUES ($1, $2, 'local', $3)
           ON CONFLICT DO NOTHING`,
          [groupId, who.principalId, ROOT.principalId],
        );
        await pool.query(
          `INSERT INTO account_home_groups (account_principal_id, group_id, source, set_by_principal_id)
           VALUES ($1, $2, 'admin', $3)
           ON CONFLICT (account_principal_id) DO UPDATE SET group_id = EXCLUDED.group_id`,
          [who.principalId, groupId, ROOT.principalId],
        );
      }

      const beforeCount = Number(
        (await pool.query('SELECT COUNT(*)::int AS n FROM account_home_groups WHERE group_id = $1', [groupId])).rows[0].n,
      );
      expect(beforeCount).toBe(2);

      const refused = await call(ADMIN_BEARER, 'DELETE', `/groups/${groupId}/home-pointers`);
      expect(refused.status).toBe(403);
      expect(refused.json).toMatchObject({
        code: 'FORBIDDEN',
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'R17',
        file: {
          targetType: 'group.home_pointer',
          targetId: groupId,
          change: {
            operation: 'clear',
          },
        },
      });

      const filed = await fileBearer(ADMIN_BEARER, refused.json.file);
      expect(filed.status).toBe(202);
      const approvalId = String(filed.json.approval.id);
      const row = await approvalRow(approvalId);
      expect(row.target_type).toBe('group.home_pointer');
      expect(row.target_id).toBe(groupId);
      expect(row.grantee_type).toBeNull();
      expect(row.grantee_principal_id).toBeNull();

      // RF-1 (section 8.3): DELETE /groups/:id/home-pointers is the root sentinel's, so the operator is
      // refused the direct door and the approval alike; a root session decides.
      const opDirect = await call(OPERATOR, 'DELETE', `/groups/${groupId}/home-pointers`);
      expect(opDirect.status).toBe(403);
      const opDecided = await decide(OPERATOR, approvalId, 'approve');
      expect([opDecided.status, opDecided.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
      const decided = await decide(ROOT, approvalId, 'approve');
      expect(decided.status).toBe(200);

      const afterCount = Number(
        (await pool.query('SELECT COUNT(*)::int AS n FROM account_home_groups WHERE group_id = $1', [groupId])).rows[0].n,
      );
      expect(afterCount).toBe(0);

      const clearAudits = (
        await pool.query(
          `SELECT action, metadata FROM audit_events
            WHERE (action = 'home_group.clear' OR action = 'group.home_pointer_clear')
            ORDER BY occurred_at DESC LIMIT 10`,
        )
      ).rows;
      const matchingPerAccount = clearAudits.filter(
        (r: any) => r.action === 'home_group.clear' && parseJson(r.metadata)?.decisionLedger?.approvalId === approvalId,
      );
      expect(matchingPerAccount.length).toBe(2);

      const matchingGroupAudit = clearAudits.find(
        (r: any) =>
          r.action === 'group.home_pointer_clear' && parseJson(r.metadata)?.decisionLedger?.approvalId === approvalId,
      );
      expect(matchingGroupAudit).toBeDefined();
    });

    it('d22-4b: enforces objectOnly grantee rejection, ordinary user standing rejection, and staleness when pointers are already cleared before decision', async () => {
      const groupId = await createGroupFixture('r17-stale', true);
      await pool.query(
        `INSERT INTO group_members (group_id, account_principal_id, source, added_by_principal_id)
         VALUES ($1, $2, 'local', $3)
         ON CONFLICT DO NOTHING`,
        [groupId, USER.principalId, ROOT.principalId],
      );
      await pool.query(
        `INSERT INTO account_home_groups (account_principal_id, group_id, source, set_by_principal_id)
         VALUES ($1, $2, 'admin', $3)
         ON CONFLICT (account_principal_id) DO UPDATE SET group_id = EXCLUDED.group_id`,
        [USER.principalId, groupId, ROOT.principalId],
      );

      const withGrantee = await fileBearer(ADMIN_BEARER, {
        targetType: 'group.home_pointer',
        targetId: groupId,
        granteePrincipalId: USER.principalId,
        change: { operation: 'clear' },
      });
      expect(withGrantee.status).toBe(422);
      expect(withGrantee.json?.code).toBe('GRANTEE_NOT_ADMISSIBLE');

      const userAttempt = await fileBearer(USER_BEARER, {
        targetType: 'group.home_pointer',
        targetId: groupId,
        change: { operation: 'clear' },
      });
      expect(userAttempt.status).toBe(403);
      expect(userAttempt.json?.code).toBe('REQUEST_STANDING_NONE');

      const filed = await fileBearer(ADMIN_BEARER, {
        targetType: 'group.home_pointer',
        targetId: groupId,
        change: { operation: 'clear' },
      });
      expect(filed.status).toBe(202);
      const approvalId = String(filed.json.approval.id);

      // Clear pointers directly as ROOT before decision -> 409 EDIT_STALE
      const directClear = await call(ROOT, 'DELETE', `/groups/${groupId}/home-pointers`);
      expect(directClear.status).toBe(200);
      expect(directClear.json?.cleared).toBe(1);

      const staleDecide = await decide(ROOT, approvalId, 'approve');
      expect(staleDecide.status).toBe(409);
      expect(staleDecide.json?.code).toBe('EDIT_STALE');
    });
  });
});
